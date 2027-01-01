import type { AuthPurpose } from 'lib/auth/auth-purpose';
import type { StrictAuthenticationProtectors } from 'lib/auth/strict-action-authentication';
import type {
  BuildClaimPacketCreateInput,
  ClaimPacketCreateOptions,
  ClaimPacketSecretBundle,
  IConsumeClaimPacketLink,
  QueuedClaimPacketCreateResult
} from 'lib/miden/claim-links/types';
import type { IShieldBurner, ShieldBurnerMode } from 'lib/miden/db/types';
import type { PerpsBurnerMetadata } from 'lib/miden/perps-key/derive';
import type { HyperliquidUserActionPayload, HyperliquidWireSignature } from 'lib/miden/perps-key/hyperliquid-digest';
import type { PredictionsBurnerMetadata } from 'lib/miden/predictions-key/derive';
import type {
  PersistedSpendingLimit,
  SerializedSpendingLimitAssessment,
  SerializedSpendingLimitDraft
} from 'lib/miden/spending-limits/types';
import { MidenMessageType, MidenRequest, MidenResponse } from 'lib/miden/types';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/constants';
import type { PlatformAuthCredential, PlatformUnlockCommand, PlatformUnlockResult } from 'lib/platform-auth/types';
import type { ShieldPendingConfirmView, ShieldTabStateSnapshot } from 'lib/shield/bridge-types';
import { TelemetryEvent } from 'lib/telemetry/types';
import type { BurnFeeFailure } from 'lib/usdcx/burn-fee-failure';
import { WalletType } from 'screens/onboarding/types';

export enum WalletMessageType {
  // Aknowledge
  Acknowledge = 'CONNECT_AKNOWLEDGE',
  // Notifications
  StateUpdated = 'STATE_UPDATED',
  // Generic Responses
  LoadingResponse = 'LOADING_RESPONSE',
  // Request-Response pairs
  GetStateRequest = 'GET_STATE_REQUEST',
  GetStateResponse = 'GET_STATE_RESPONSE',
  RebuildWalletStorageRequest = 'REBUILD_WALLET_STORAGE_REQUEST',
  RebuildWalletStorageResponse = 'REBUILD_WALLET_STORAGE_RESPONSE',
  NewWalletRequest = 'NEW_WALLET_REQUEST',
  NewWalletResponse = 'NEW_WALLET_RESPONSE',
  NewWalletFromHotKeyRequest = 'NEW_WALLET_FROM_HOT_KEY_REQUEST',
  NewWalletFromHotKeyResponse = 'NEW_WALLET_FROM_HOT_KEY_RESPONSE',
  ImportFromClientRequest = 'IMPORT_FROM_CLIENT_REQUEST',
  ImportFromClientResponse = 'IMPORT_FROM_CLIENT_RESPONSE',
  UnlockRequest = 'UNLOCK_REQUEST',
  UnlockResponse = 'UNLOCK_RESPONSE',
  PlatformUnlockRequest = 'PLATFORM_UNLOCK_REQUEST',
  PlatformUnlockResponse = 'PLATFORM_UNLOCK_RESPONSE',
  PlatformResetRequest = 'PLATFORM_RESET_REQUEST',
  PlatformResetResponse = 'PLATFORM_RESET_RESPONSE',
  LockRequest = 'LOCK_REQUEST',
  LockResponse = 'LOCK_RESPONSE',
  CreateAccountRequest = 'CREATE_ACCOUNT_REQUEST',
  CreateAccountResponse = 'CREATE_ACCOUNT_RESPONSE',
  UpdateCurrentAccountRequest = 'UPDATE_CURRENT_ACCOUNT_REQUEST',
  UpdateCurrentAccountResponse = 'UPDATE_CURRENT_ACCOUNT_RESPONSE',
  RevealPublicKeyRequest = 'REVEAL_PUBLIC_KEY_REQUEST',
  RevealPublicKeyResponse = 'REVEAL_PUBLIC_KEY_RESPONSE',
  RevealViewKeyRequest = 'REVEAL_VIEW_KEY_REQUEST',
  RevealViewKeyResponse = 'REVEAL_VIEW_KEY_RESPONSE',
  RevealPrivateKeyRequest = 'REVEAL_PRIVATE_KEY_REQUEST',
  RevealPrivateKeyResponse = 'REVEAL_PRIVATE_KEY_RESPONSE',
  ExportAccountFileRequest = 'EXPORT_ACCOUNT_FILE_REQUEST',
  ExportAccountFileResponse = 'EXPORT_ACCOUNT_FILE_RESPONSE',
  RevealHotKeyRequest = 'REVEAL_HOT_KEY_REQUEST',
  RevealHotKeyResponse = 'REVEAL_HOT_KEY_RESPONSE',
  RevealMnemonicRequest = 'REVEAL_MNEMONIC_REQUEST',
  RevealMnemonicResponse = 'REVEAL_MNEMONIC_RESPONSE',
  ExportWalletBackupMaterialRequest = 'EXPORT_WALLET_BACKUP_MATERIAL_REQUEST',
  ExportWalletBackupMaterialResponse = 'EXPORT_WALLET_BACKUP_MATERIAL_RESPONSE',
  RemoveSeedPhraseRequest = 'REMOVE_SEED_PHRASE_REQUEST',
  RemoveSeedPhraseResponse = 'REMOVE_SEED_PHRASE_RESPONSE',
  ProvideRecoverySeedRequest = 'PROVIDE_RECOVERY_SEED_REQUEST',
  ProvideRecoverySeedResponse = 'PROVIDE_RECOVERY_SEED_RESPONSE',
  GuardianSignatureSchemeStatusRequest = 'GUARDIAN_SIGNATURE_SCHEME_STATUS_REQUEST',
  GuardianSignatureSchemeStatusResponse = 'GUARDIAN_SIGNATURE_SCHEME_STATUS_RESPONSE',
  SwitchGuardianSignatureSchemeRequest = 'SWITCH_GUARDIAN_SIGNATURE_SCHEME_REQUEST',
  SwitchGuardianSignatureSchemeResponse = 'SWITCH_GUARDIAN_SIGNATURE_SCHEME_RESPONSE',
  PrepareRecoveryRequest = 'PREPARE_RECOVERY_REQUEST',
  PrepareRecoveryResponse = 'PREPARE_RECOVERY_RESPONSE',
  ReleaseRecoveryRequest = 'RELEASE_RECOVERY_REQUEST',
  ReleaseRecoveryResponse = 'RELEASE_RECOVERY_RESPONSE',
  RemoveAccountRequest = 'REMOVE_ACCOUNT_REQUEST',
  RemoveAccountResponse = 'REMOVE_ACCOUNT_RESPONSE',
  EditAccountRequest = 'EDIT_ACCOUNT_REQUEST',
  EditAccountResponse = 'EDIT_ACCOUNT_RESPONSE',
  ImportAccountRequest = 'IMPORT_ACCOUNT_REQUEST',
  ImportAccountResponse = 'IMPORT_ACCOUNT_RESPONSE',
  ImportWatchOnlyAccountRequest = 'IMPORT_WATCH_ONLY_ACCOUNT_REQUEST',
  ImportWatchOnlyAccountResponse = 'IMPORT_WATCH_ONLY_ACCOUNT_RESPONSE',
  ImportMnemonicAccountRequest = 'IMPORT_MNEMONIC_ACCOUNT_REQUEST',
  ImportMnemonicAccountResponse = 'IMPORT_MNEMONIC_ACCOUNT_RESPONSE',
  UpdateSettingsRequest = 'UPDATE_SETTINGS_REQUEST',
  UpdateSettingsResponse = 'UPDATE_SETTINGS_RESPONSE',
  GetSpendingLimitRequest = 'GET_SPENDING_LIMIT_REQUEST',
  GetSpendingLimitResponse = 'GET_SPENDING_LIMIT_RESPONSE',
  SaveSpendingLimitRequest = 'SAVE_SPENDING_LIMIT_REQUEST',
  SaveSpendingLimitResponse = 'SAVE_SPENDING_LIMIT_RESPONSE',
  AssessSpendingLimitRequest = 'ASSESS_SPENDING_LIMIT_REQUEST',
  AssessSpendingLimitResponse = 'ASSESS_SPENDING_LIMIT_RESPONSE',
  GetStrictAuthenticationProtectorsRequest = 'GET_STRICT_AUTHENTICATION_PROTECTORS_REQUEST',
  GetStrictAuthenticationProtectorsResponse = 'GET_STRICT_AUTHENTICATION_PROTECTORS_RESPONSE',
  VerifyStrictActionAuthenticationRequest = 'VERIFY_STRICT_ACTION_AUTHENTICATION_REQUEST',
  VerifyStrictActionAuthenticationResponse = 'VERIFY_STRICT_ACTION_AUTHENTICATION_RESPONSE',
  SignTransactionRequest = 'SIGN_TRANSACTION_REQUEST',
  SignTransactionResponse = 'SIGN_TRANSACTION_RESPONSE',
  SignWordRequest = 'SIGN_WORD_REQUEST',
  SignWordResponse = 'SIGN_WORD_RESPONSE',
  SignEvmRequest = 'SIGN_EVM_REQUEST',
  SignEvmResponse = 'SIGN_EVM_RESPONSE',
  SignRelayRequest = 'SIGN_RELAY_REQUEST',
  SignRelayResponse = 'SIGN_RELAY_RESPONSE',
  GetBorrowLoanAddressRequest = 'GET_BORROW_LOAN_ADDRESS_REQUEST',
  GetBorrowLoanAddressResponse = 'GET_BORROW_LOAN_ADDRESS_RESPONSE',
  SignBorrowLoanRequest = 'SIGN_BORROW_LOAN_REQUEST',
  SignBorrowLoanResponse = 'SIGN_BORROW_LOAN_RESPONSE',
  PerpsListBurnersRequest = 'PERPS_LIST_BURN_REQUEST',
  PerpsListBurnersResponse = 'PERPS_LIST_BURN_RESPONSE',
  PerpsCreateBurnerRequest = 'PERPS_CREATE_BURN_REQUEST',
  PerpsCreateBurnerResponse = 'PERPS_CREATE_BURN_RESPONSE',
  PerpsRenameBurnerRequest = 'PERPS_RENAME_BURN_REQUEST',
  PerpsRenameBurnerResponse = 'PERPS_RENAME_BURN_RESPONSE',
  PerpsRestoreBurnersRequest = 'PERPS_RESTORE_BURN_REQUEST',
  PerpsRestoreBurnersResponse = 'PERPS_RESTORE_BURN_RESPONSE',
  PerpsPreviewBurnerAddressesRequest = 'PERPS_PREVIEW_BURN_REQUEST',
  PerpsPreviewBurnerAddressesResponse = 'PERPS_PREVIEW_BURN_RESPONSE',
  PerpsEnsureAgentRequest = 'PERPS_ENSURE_AGENT_REQUEST',
  PerpsEnsureAgentResponse = 'PERPS_ENSURE_AGENT_RESPONSE',
  PerpsMarkAgentApprovedRequest = 'PERPS_MARK_AGENT_APPROVED_REQUEST',
  PerpsMarkAgentApprovedResponse = 'PERPS_MARK_AGENT_APPROVED_RESPONSE',
  PerpsSignL1ActionRequest = 'PERPS_SIGN_L1_ACTION_REQUEST',
  PerpsSignL1ActionResponse = 'PERPS_SIGN_L1_ACTION_RESPONSE',
  PerpsSignUserActionRequest = 'PERPS_SIGN_USER_ACTION_REQUEST',
  PerpsSignUserActionResponse = 'PERPS_SIGN_USER_ACTION_RESPONSE',
  PerpsSignBurnerEvmOpRequest = 'PERPS_SIGN_BURNER_EVM_OP_REQUEST',
  PerpsSignBurnerEvmOpResponse = 'PERPS_SIGN_BURNER_EVM_OP_RESPONSE',
  PredictionsListBurnersRequest = 'PREDICTIONS_LIST_BURN_REQUEST',
  PredictionsListBurnersResponse = 'PREDICTIONS_LIST_BURN_RESPONSE',
  PredictionsCreateBurnerRequest = 'PREDICTIONS_CREATE_BURN_REQUEST',
  PredictionsCreateBurnerResponse = 'PREDICTIONS_CREATE_BURN_RESPONSE',
  PredictionsRenameBurnerRequest = 'PREDICTIONS_RENAME_BURN_REQUEST',
  PredictionsRenameBurnerResponse = 'PREDICTIONS_RENAME_BURN_RESPONSE',
  PredictionsRestoreBurnersRequest = 'PREDICTIONS_RESTORE_BURN_REQUEST',
  PredictionsRestoreBurnersResponse = 'PREDICTIONS_RESTORE_BURN_RESPONSE',
  PredictionsPreviewBurnerAddressesRequest = 'PREDICTIONS_PREVIEW_BURN_REQUEST',
  PredictionsPreviewBurnerAddressesResponse = 'PREDICTIONS_PREVIEW_BURN_RESPONSE',
  PredictionsEnsureAgentRequest = 'PREDICTIONS_ENSURE_AGENT_REQUEST',
  PredictionsEnsureAgentResponse = 'PREDICTIONS_ENSURE_AGENT_RESPONSE',
  PredictionsMarkAgentApprovedRequest = 'PREDICTIONS_MARK_AGENT_APPROVED_REQUEST',
  PredictionsMarkAgentApprovedResponse = 'PREDICTIONS_MARK_AGENT_APPROVED_RESPONSE',
  PredictionsSignL1ActionRequest = 'PREDICTIONS_SIGN_L1_ACTION_REQUEST',
  PredictionsSignL1ActionResponse = 'PREDICTIONS_SIGN_L1_ACTION_RESPONSE',
  PredictionsSignUserActionRequest = 'PREDICTIONS_SIGN_USER_ACTION_REQUEST',
  PredictionsSignUserActionResponse = 'PREDICTIONS_SIGN_USER_ACTION_RESPONSE',
  PredictionsSignBurnerEvmOpRequest = 'PREDICTIONS_SIGN_BURNER_EVM_OP_REQUEST',
  PredictionsSignBurnerEvmOpResponse = 'PREDICTIONS_SIGN_BURNER_EVM_OP_RESPONSE',
  ShieldGetOrCreateBurnerRequest = 'SHIELD_GET_OR_CREATE_BURNER_REQUEST',
  ShieldGetOrCreateBurnerResponse = 'SHIELD_GET_OR_CREATE_BURNER_RESPONSE',
  ShieldRotateBurnerRequest = 'SHIELD_ROTATE_BURNER_REQUEST',
  ShieldRotateBurnerResponse = 'SHIELD_ROTATE_BURNER_RESPONSE',
  ShieldRetireBurnerRequest = 'SHIELD_RETIRE_BURNER_REQUEST',
  ShieldRetireBurnerResponse = 'SHIELD_RETIRE_BURNER_RESPONSE',
  ShieldListBurnersRequest = 'SHIELD_LIST_BURNERS_REQUEST',
  ShieldListBurnersResponse = 'SHIELD_LIST_BURNERS_RESPONSE',
  ShieldUpdateBurnerRequest = 'SHIELD_UPDATE_BURNER_REQUEST',
  ShieldUpdateBurnerResponse = 'SHIELD_UPDATE_BURNER_RESPONSE',
  ShieldDerivePreviewRequest = 'SHIELD_DERIVE_PREVIEW_REQUEST',
  ShieldDerivePreviewResponse = 'SHIELD_DERIVE_PREVIEW_RESPONSE',
  ShieldSignEvmOpRequest = 'SHIELD_SIGN_EVM_OP_REQUEST',
  ShieldSignEvmOpResponse = 'SHIELD_SIGN_EVM_OP_RESPONSE',
  ShieldSignPersonalMessageRequest = 'SHIELD_SIGN_PERSONAL_MESSAGE_REQUEST',
  ShieldSignPersonalMessageResponse = 'SHIELD_SIGN_PERSONAL_MESSAGE_RESPONSE',
  ShieldSignTypedDataRequest = 'SHIELD_SIGN_TYPED_DATA_REQUEST',
  ShieldSignTypedDataResponse = 'SHIELD_SIGN_TYPED_DATA_RESPONSE',
  ShieldGetTransitRingStatusRequest = 'SHIELD_GET_TRANSIT_RING_STATUS_REQUEST',
  ShieldGetTransitRingStatusResponse = 'SHIELD_GET_TRANSIT_RING_STATUS_RESPONSE',
  ShieldEnsureTransitRingRequest = 'SHIELD_ENSURE_TRANSIT_RING_REQUEST',
  ShieldEnsureTransitRingResponse = 'SHIELD_ENSURE_TRANSIT_RING_RESPONSE',
  ShieldTabStateUpdated = 'SHIELD_TAB_STATE_UPDATED',
  ShieldGetActiveTabStateRequest = 'SHIELD_GET_ACTIVE_TAB_STATE_REQUEST',
  ShieldGetActiveTabStateResponse = 'SHIELD_GET_ACTIVE_TAB_STATE_RESPONSE',
  ShieldSetSidePanelOpenRequest = 'SHIELD_SET_SIDE_PANEL_OPEN_REQUEST',
  ShieldSetSidePanelOpenResponse = 'SHIELD_SET_SIDE_PANEL_OPEN_RESPONSE',
  ShieldResolveConfirmRequest = 'SHIELD_RESOLVE_CONFIRM_REQUEST',
  ShieldResolveConfirmResponse = 'SHIELD_RESOLVE_CONFIRM_RESPONSE',
  ShieldGetPendingConfirmRequest = 'SHIELD_GET_PENDING_CONFIRM_REQUEST',
  ShieldGetPendingConfirmResponse = 'SHIELD_GET_PENDING_CONFIRM_RESPONSE',
  ShieldConnectTabRequest = 'SHIELD_CONNECT_TAB_REQUEST',
  ShieldConnectTabResponse = 'SHIELD_CONNECT_TAB_RESPONSE',
  ShieldDisconnectTabRequest = 'SHIELD_DISCONNECT_TAB_REQUEST',
  ShieldDisconnectTabResponse = 'SHIELD_DISCONNECT_TAB_RESPONSE',
  ShieldSwitchChainRequest = 'SHIELD_SWITCH_CHAIN_REQUEST',
  ShieldSwitchChainResponse = 'SHIELD_SWITCH_CHAIN_RESPONSE',
  ShieldSetModeRequest = 'SHIELD_SET_MODE_REQUEST',
  ShieldSetModeResponse = 'SHIELD_SET_MODE_RESPONSE',
  ShieldSubmitInternalBatchRequest = 'SHIELD_SUBMIT_INTERNAL_BATCH_REQUEST',
  ShieldSubmitInternalBatchResponse = 'SHIELD_SUBMIT_INTERNAL_BATCH_RESPONSE',
  GetClaimPacketSecretRequest = 'GET_CLAIM_PACKET_SECRET_REQUEST',
  GetClaimPacketSecretResponse = 'GET_CLAIM_PACKET_SECRET_RESPONSE',
  StageEphemeralClaimSecretRequest = 'STAGE_EPHEMERAL_CLAIM_SECRET_REQUEST',
  StageEphemeralClaimSecretResponse = 'STAGE_EPHEMERAL_CLAIM_SECRET_RESPONSE',
  DeleteEphemeralClaimSecretRequest = 'DELETE_EPHEMERAL_CLAIM_SECRET_REQUEST',
  DeleteEphemeralClaimSecretResponse = 'DELETE_EPHEMERAL_CLAIM_SECRET_RESPONSE',
  QueueClaimPacketCreateRequest = 'QUEUE_CLAIM_PACKET_CREATE_REQUEST',
  QueueClaimPacketCreateResponse = 'QUEUE_CLAIM_PACKET_CREATE_RESPONSE',
  GetClaimPacketSyncHeightRequest = 'GET_CLAIM_PACKET_SYNC_HEIGHT_REQUEST',
  GetClaimPacketSyncHeightResponse = 'GET_CLAIM_PACKET_SYNC_HEIGHT_RESPONSE',
  PersistNewHotKeyRequest = 'PERSIST_NEW_HOT_KEY_REQUEST',
  PersistNewHotKeyResponse = 'PERSIST_NEW_HOT_KEY_RESPONSE',
  SwapHotKeyRequest = 'SWAP_HOT_KEY_REQUEST',
  SwapHotKeyResponse = 'SWAP_HOT_KEY_RESPONSE',
  ImportHotKeyPairRequest = 'IMPORT_HOT_KEY_PAIR_REQUEST',
  ImportHotKeyPairResponse = 'IMPORT_HOT_KEY_PAIR_RESPONSE',
  SetGuardianEndpointRequest = 'SET_GUARDIAN_ENDPOINT_REQUEST',
  SetGuardianEndpointResponse = 'SET_GUARDIAN_ENDPOINT_RESPONSE',
  RevertGuardianEndpointRequest = 'REVERT_GUARDIAN_ENDPOINT_REQUEST',
  RevertGuardianEndpointResponse = 'REVERT_GUARDIAN_ENDPOINT_RESPONSE',
  SetGuardianOperatorCommitmentRequest = 'SET_GUARDIAN_OPERATOR_COMMITMENT_REQUEST',
  SetGuardianOperatorCommitmentResponse = 'SET_GUARDIAN_OPERATOR_COMMITMENT_RESPONSE',
  SetGuardianSyncStatusRequest = 'SET_GUARDIAN_SYNC_STATUS_REQUEST',
  SetGuardianSyncStatusResponse = 'SET_GUARDIAN_SYNC_STATUS_RESPONSE',
  MarkHotKeyRotatedOutRequest = 'MARK_HOT_KEY_ROTATED_OUT_REQUEST',
  MarkHotKeyRotatedOutResponse = 'MARK_HOT_KEY_ROTATED_OUT_RESPONSE',
  RetireRotatedOutHotKeyRequest = 'RETIRE_ROTATED_OUT_HOT_KEY_REQUEST',
  RetireRotatedOutHotKeyResponse = 'RETIRE_ROTATED_OUT_HOT_KEY_RESPONSE',
  BackupRefreshRequest = 'BACKUP_REFRESH_REQUEST',
  BackupRefreshResponse = 'BACKUP_REFRESH_RESPONSE',
  BackupDeleteProfileRequest = 'BACKUP_DELETE_PROFILE_REQUEST',
  BackupDeleteProfileResponse = 'BACKUP_DELETE_PROFILE_RESPONSE',
  CheckGuardianDriftRequest = 'CHECK_GUARDIAN_DRIFT_REQUEST',
  CheckGuardianDriftResponse = 'CHECK_GUARDIAN_DRIFT_RESPONSE',
  ApplyUserGuardianEndpointRequest = 'APPLY_USER_GUARDIAN_ENDPOINT_REQUEST',
  ApplyUserGuardianEndpointResponse = 'APPLY_USER_GUARDIAN_ENDPOINT_RESPONSE',
  StartGuardianRecoveryRequest = 'START_GUARDIAN_RECOVERY_REQUEST',
  StartGuardianRecoveryResponse = 'START_GUARDIAN_RECOVERY_RESPONSE',
  GetPublicKeyForCommitmentRequest = 'GET_PUBLIC_KEY_FOR_COMMITMENT_REQUEST',
  GetPublicKeyForCommitmentResponse = 'GET_PUBLIC_KEY_FOR_COMMITMENT_RESPONSE',
  GetAuthSecretKeyRequest = 'GET_AUTH_SECRET_KEY_REQUEST',
  GetAuthSecretKeyResponse = 'GET_AUTH_SECRET_KEY_RESPONSE',
  SubmitTransactionRequest = 'SUBMIT_TRANSACTION_REQUEST',
  SubmitTransactionResponse = 'SUBMIT_TRANSACTION_RESPONSE',
  ConfirmationRequest = 'CONFIRMATION_REQUEST',
  ConfirmationResponse = 'CONFIRMATION_RESPONSE',
  PageRequest = 'PAGE_REQUEST',
  PageResponse = 'PAGE_RESPONSE',
  DAppGetPayloadRequest = 'DAPP_GET_PAYLOAD_REQUEST',
  DAppGetPayloadResponse = 'DAPP_GET_PAYLOAD_RESPONSE',
  DAppPermConfirmationRequest = 'DAPP_PERM_CONFIRMATION_REQUEST',
  DAppPermConfirmationResponse = 'DAPP_PERM_CONFIRMATION_RESPONSE',
  DAppSignConfirmationRequest = 'DAPP_SIGN_CONFIRMATION_REQUEST',
  DAppSignConfirmationResponse = 'DAPP_SIGN_CONFIRMATION_RESPONSE',
  DAppDecryptConfirmationRequest = 'DAPP_DECRYPT_CONFIRMATION_REQUEST',
  DAppDecryptConfirmationResponse = 'DAPP_DECRYPT_CONFIRMATION_RESPONSE',
  DAppRecordsConfirmationRequest = 'DAPP_RECORDS_CONFIRMATION_REQUEST',
  DAppRecordsConfirmationResponse = 'DAPP_RECORDS_CONFIRMATION_RESPONSE',
  DAppTransactionConfirmationRequest = 'DAPP_TRANSACTION_CONFIRMATION_REQUEST',
  DAppTransactionConfirmationResponse = 'DAPP_TRANSACTION_CONFIRMATION_RESPONSE',
  DAppBulkTransactionsConfirmationRequest = 'DAPP_BULK_TRANSACTIONS_CONFIRMATION_REQUEST',
  DAppBulkTransactionsConfirmationResponse = 'DAPP_BULK_TRANSACTIONS_CONFIRMATION_RESPONSE',
  DAppDeployConfirmationRequest = 'DAPP_DEPLOY_CONFIRMATION_REQUEST',
  DAppDeployConfirmationResponse = 'DAPP_DEPLOY_CONFIRMATION_RESPONSE',
  DAppGetAllSessionsRequest = 'DAPP_GET_ALL_SESSIONS_REQUEST',
  DAppGetAllSessionsResponse = 'DAPP_GET_ALL_SESSIONS_RESPONSE',
  DAppRemoveSessionRequest = 'DAPP_REMOVE_SESSION_REQUEST',
  DAppRemoveSessionResponse = 'DAPP_REMOVE_SESSION_RESPONSE',
  DecryptCiphertextsRequest = 'DECRYPT_CIPHERTEXTS_REQUEST',
  DecryptCiphertextsResponse = 'DECRYPT_CIPHERTEXTS_RESPONSE',
  GetOwnedRecordsRequest = 'GET_OWNED_RECORDS_REQUEST',
  GetOwnedRecordsResponse = 'GET_OWNED_RECORDS_RESPONSE',
  // Sync messages (service worker <-> frontend)
  SyncCompleted = 'SYNC_COMPLETED',
  SyncRequest = 'SYNC_REQUEST',
  SyncResponse = 'SYNC_RESPONSE',
  // Cross-tab claim coordination
  NoteClaimStarted = 'NOTE_CLAIM_STARTED',
  NoteClaimStartedResponse = 'NOTE_CLAIM_STARTED_RESPONSE',
  // Transaction processing (popup → SW)
  ProcessTransactionsRequest = 'PROCESS_TRANSACTIONS_REQUEST',
  ProcessTransactionsResponse = 'PROCESS_TRANSACTIONS_RESPONSE',
  // A page's delivery write (page → SW), so the SW's delivery sweep looks again
  NoteDeliveryWrittenRequest = 'NOTE_DELIVERY_WRITTEN_REQUEST',
  NoteDeliveryWrittenResponse = 'NOTE_DELIVERY_WRITTEN_RESPONSE',
  // Developer endpoint overrides (popup → SW): re-hydrate the SW's override
  // cache + rebuild its Miden client singleton(s) after a save.
  ReloadEndpointOverridesRequest = 'RELOAD_ENDPOINT_OVERRIDES_REQUEST',
  ReloadEndpointOverridesResponse = 'RELOAD_ENDPOINT_OVERRIDES_RESPONSE',
  // Note operations (popup → SW)
  ImportNoteBytesRequest = 'IMPORT_NOTE_BYTES_REQUEST',
  ImportNoteBytesResponse = 'IMPORT_NOTE_BYTES_RESPONSE',
  RetryDeadletteredNotesRequest = 'RETRY_DEADLETTERED_NOTES_REQUEST',
  RetryDeadletteredNotesResponse = 'RETRY_DEADLETTERED_NOTES_RESPONSE',
  RetrySwapPaybackVerificationRequest = 'RETRY_SWAP_PAYBACK_VERIFICATION_REQUEST',
  RetrySwapPaybackVerificationResponse = 'RETRY_SWAP_PAYBACK_VERIFICATION_RESPONSE',
  ExportNoteRequest = 'EXPORT_NOTE_REQUEST',
  ExportNoteResponse = 'EXPORT_NOTE_RESPONSE',
  GetInputNoteDetailsRequest = 'GET_INPUT_NOTE_DETAILS_REQUEST',
  GetInputNoteDetailsResponse = 'GET_INPUT_NOTE_DETAILS_RESPONSE',
  ReportTelemetryEventRequest = 'REPORT_TELEMETRY_EVENT_REQUEST',
  ReportTelemetryEventResponse = 'REPORT_TELEMETRY_EVENT_RESPONSE',
  // USDCx burn fee dry run (popup → backend)
  EstimateUsdcxBurnFeeRequest = 'ESTIMATE_USDCX_BURN_FEE_REQUEST',
  EstimateUsdcxBurnFeeResponse = 'ESTIMATE_USDCX_BURN_FEE_RESPONSE',
  // Actionable Push Alerts identity signing
  GetAlertsPublicKeyRequest = 'GET_ALERTS_PUBLIC_KEY_REQUEST',
  GetAlertsPublicKeyResponse = 'GET_ALERTS_PUBLIC_KEY_RESPONSE',
  SignAlertsLoginRequest = 'SIGN_ALERTS_LOGIN_REQUEST',
  SignAlertsLoginResponse = 'SIGN_ALERTS_LOGIN_RESPONSE',
  GetAlertsE2eePublicKeyRequest = 'GET_ALERTS_E2EE_PUBLIC_KEY_REQUEST',
  GetAlertsE2eePublicKeyResponse = 'GET_ALERTS_E2EE_PUBLIC_KEY_RESPONSE',
  DecryptAlertEnvelopeRequest = 'DECRYPT_ALERT_ENVELOPE_REQUEST',
  DecryptAlertEnvelopeResponse = 'DECRYPT_ALERT_ENVELOPE_RESPONSE'
}

export type WalletNotification = StateUpdated | SyncCompleted | NoteClaimStarted | ShieldTabStateUpdated;

export interface WalletMessageBase {
  type: WalletMessageType | MidenMessageType;
}

export interface AcknowledgeRequest extends WalletMessageBase {
  type: WalletMessageType.Acknowledge;
  origin: string;
  payload: any;
  beacon?: boolean;
  encrypted?: boolean;
}

export interface AcknowledgeResponse extends WalletMessageBase {
  type: WalletMessageType.Acknowledge;
  payload: string;
  encrypted?: boolean;
}

export interface StateUpdated extends WalletMessageBase {
  type: WalletMessageType.StateUpdated;
}

export interface SerializedVaultAsset {
  faucetId: string;
  amountBaseUnits: string;
  metadata?: {
    decimals: number;
    symbol: string;
    name: string;
    description?: string;
    /** See `AssetMetadata.scaleIsUnknown` — dropping it here would launder a guess into a fact. */
    scaleIsUnknown?: boolean;
  };
}

export interface BalanceVaultSnapshotDto {
  accountNonce: string;
  vaultAssets: SerializedVaultAsset[];
}

export interface SyncData {
  notes: SerializedConsumableNote[];
  vaultAssets: SerializedVaultAsset[];
  accountPublicKey: string;
  /** Network + nonce of the SAME account/vault read. Old cached payloads have no proof. */
  balanceSnapshot?: import('lib/miden/balance-snapshot').BalanceSnapshot;
  // When the service worker's last successful sync finished, so a reader can tell a
  // live result from the snapshot persisted by an earlier session. A pass whose sync
  // failed repeats the previous value. Absent before this service worker's first
  // successful sync, and from snapshots written before the field existed.
  syncedAt?: number;
}

export interface SyncCompleted extends WalletMessageBase {
  type: WalletMessageType.SyncCompleted;
}

export interface SyncRequest extends WalletMessageBase {
  type: WalletMessageType.SyncRequest;
  force?: boolean;
}

export interface SyncResponse extends WalletMessageBase {
  type: WalletMessageType.SyncResponse;
}

export interface SerializedConsumableNote {
  id: string;
  faucetId: string;
  amountBaseUnits: string;
  senderAddress: string;
  noteType?: string; // 'public' | 'private' | 'unknown'
  /** Estimated epoch ms when the sender can reclaim this P2IDE note; absent for non-recallable notes. */
  recallableAtMs?: number;
  /** The note is a standard P2ID or P2IDE payment; absent reads as not. */
  standardPayment?: boolean;
  /** A payback of a PSWAP order this device did not place (`ConsumableNote.peerSwapPayback`); absent reads as not. */
  peerSwapPayback?: boolean;
  /** The note holds fungible assets beyond the one `faucetId` and `amountBaseUnits` describe; absent reads as not. */
  carriesMoreAssets?: boolean;
  /** Note inclusion time, in Unix seconds. */
  receivedAt?: number;
  swapOrder?: {
    orderId: string;
    depth: number;
    role: 'tip' | 'payback';
    lineageState: 'active' | 'filled' | 'reclaimed';
    expiresAt: number;
    expiryTriggeredAt?: number;
    autoConsume?: boolean;
  };
  metadata?: {
    decimals: number;
    symbol: string;
    name: string;
    description?: string;
    /** See `AssetMetadata.scaleIsUnknown` — dropping it here would launder a guess into a fact. */
    scaleIsUnknown?: boolean;
  };
}

export interface NoteClaimStarted extends WalletMessageBase {
  type: WalletMessageType.NoteClaimStarted;
  noteId: string;
}

export interface NoteClaimStartedResponse extends WalletMessageBase {
  type: WalletMessageType.NoteClaimStartedResponse;
}

export interface ProcessTransactionsRequest extends WalletMessageBase {
  type: WalletMessageType.ProcessTransactionsRequest;
}

export interface ProcessTransactionsResponse extends WalletMessageBase {
  type: WalletMessageType.ProcessTransactionsResponse;
}

/**
 * A delivery write an extension page made, such as Retry's landing or the in-app reconciler's, which the background
 * counts as one of its own so its idle delivery sweep queries again. It carries no row data: the sweep reads the rows.
 * Extension-only: on mobile and desktop the writer and the sweep share a realm and its count.
 */
export interface NoteDeliveryWrittenRequest extends WalletMessageBase {
  type: WalletMessageType.NoteDeliveryWrittenRequest;
}

export interface NoteDeliveryWrittenResponse extends WalletMessageBase {
  type: WalletMessageType.NoteDeliveryWrittenResponse;
}

/**
 * Tell the SW to re-hydrate `lib/miden-chain/effective-endpoints`'s
 * module-level override cache from storage and dispose its Miden client
 * singleton(s), so the next `getMidenClient()` rebuilds against the
 * freshly-saved endpoints. Fire-and-forget from the caller's perspective
 * (the response payload carries no data) — mirrors `ProcessTransactionsRequest`.
 * Still pairs with a Response type: `IntercomServer.processMessage` treats a
 * handler returning `undefined` as "Not Found" and errors the round trip, so
 * every case in `processRequest` must resolve to a typed response, even ones
 * with nothing to report. Extension-only: mobile/desktop share the frontend's
 * JS realm, so `applyEndpointOverride` alone already takes effect there.
 */
export interface ReloadEndpointOverridesRequest extends WalletMessageBase {
  type: WalletMessageType.ReloadEndpointOverridesRequest;
}

export interface ReloadEndpointOverridesResponse extends WalletMessageBase {
  type: WalletMessageType.ReloadEndpointOverridesResponse;
}

export interface ImportNoteBytesRequest extends WalletMessageBase {
  type: WalletMessageType.ImportNoteBytesRequest;
  noteBytes: string; // base64 encoded
}

export interface ImportNoteBytesResponse extends WalletMessageBase {
  type: WalletMessageType.ImportNoteBytesResponse;
  noteId: string;
}

/**
 * Drain the note dead-letter store back onto the import queue (#788 follow-up)
 * — the Activity notice's Retry. Handled in the realm that owns the import
 * pass: the SW on extension, the single realm on mobile/desktop.
 */
export interface RetryDeadletteredNotesRequest extends WalletMessageBase {
  type: WalletMessageType.RetryDeadletteredNotesRequest;
}

export interface RetryDeadletteredNotesResponse extends WalletMessageBase {
  type: WalletMessageType.RetryDeadletteredNotesResponse;
  /** How many notes were moved back onto the import queue. */
  requeued: number;
}

export interface RetrySwapPaybackVerificationRequest extends WalletMessageBase {
  type: WalletMessageType.RetrySwapPaybackVerificationRequest;
  transactionId: string;
}

export interface RetrySwapPaybackVerificationResponse extends WalletMessageBase {
  type: WalletMessageType.RetrySwapPaybackVerificationResponse;
  applied: boolean;
}

export interface ExportNoteRequest extends WalletMessageBase {
  type: WalletMessageType.ExportNoteRequest;
  noteId: string;
}

export interface ExportNoteResponse extends WalletMessageBase {
  type: WalletMessageType.ExportNoteResponse;
  noteBytes: string; // base64 encoded
}

export interface SerializedInputNoteDetail {
  noteId: string;
  state: string; // serialized InputNoteState — plain string, not SDK enum
  senderAccountId?: string;
  assets: Array<{ amount: string; faucetId: string }>;
  nullifier: string;
}

export interface GetInputNoteDetailsRequest extends WalletMessageBase {
  type: WalletMessageType.GetInputNoteDetailsRequest;
  noteIds: string[];
}

export interface ReportTelemetryEventRequest extends WalletMessageBase {
  type: WalletMessageType.ReportTelemetryEventRequest;
  /** Only the event. Version and platform are derived in the background. */
  event: TelemetryEvent;
}

export interface ReportTelemetryEventResponse extends WalletMessageBase {
  type: WalletMessageType.ReportTelemetryEventResponse;
}

export interface GetInputNoteDetailsResponse extends WalletMessageBase {
  type: WalletMessageType.GetInputNoteDetailsResponse;
  notes: SerializedInputNoteDetail[];
}

export interface EstimateUsdcxBurnFeeRequest extends WalletMessageBase {
  type: WalletMessageType.EstimateUsdcxBurnFeeRequest;
  /** The account that burns. */
  accountPublicKey: string;
  /** The chain the burn pays out on. The recipient does not change the cost, so the request names none. */
  destinationChainId: number;
}

/**
 * What a USDCx burn fee estimate found: the native-asset base units to hold back for the burn's cost once `measured`
 * (0n for a burn that costs nothing), `busy` when the WASM lock was not won in time so no dry run ran, or `failed`
 * when the dry run ran and could not measure, or could not be built.
 */
export type UsdcxBurnFeeEstimate =
  | { outcome: 'measured'; reserve: bigint; faucetId: string; scope: string }
  | { outcome: 'busy' }
  | { outcome: 'failed'; failure?: BurnFeeFailure };

/** A {@link UsdcxBurnFeeEstimate} on the wire, its reserve as a decimal string. */
export type EstimateUsdcxBurnFeeResponse = WalletMessageBase & {
  type: WalletMessageType.EstimateUsdcxBurnFeeResponse;
} & (
    | { outcome: 'measured'; feeReserve: string; faucetId: string; scope: string }
    | { outcome: 'busy' }
    | { outcome: 'failed'; failure?: BurnFeeFailure }
  );

export interface GetStateRequest extends WalletMessageBase {
  type: WalletMessageType.GetStateRequest;
  // TODO: Add an enum param here for determining which wallet type
}

export interface GetStateResponse extends WalletMessageBase {
  type: WalletMessageType.GetStateResponse;
  state: WalletState & { backendInitialized?: boolean };
}

// TODO: Make generalizable and pull out somewhere
export type GuardianRecoveryAction =
  | { type: 'switch-guardian'; accountId: string; newGuardianEndpoint: string }
  | { type: 'replace-hot-key'; accountId: string; revokedSignerCommitment?: string }
  | ({ type: 'switch-signature-scheme'; accountId: string; targetScheme: AuthScheme } & GuardianSignatureSwitchTerms)
  | { type: 'update-procedure-threshold'; accountId: string; procedure: string; threshold: number };

export interface GuardianSignatureSwitchTerms {
  guardianEndpoint: string;
  initialCommitment: string;
  guardianCommitment: string;
  oldSignerCommitments: [string, string];
  targetScheme?: AuthScheme;
  maxFee: string;
  newHotCommitment?: string;
  newColdCommitment?: string;
}

export interface GuardianSignatureSchemeStatus {
  scheme: AuthScheme | null;
  pending: boolean;
  pendingTransactionId?: string;
  eligibility: {
    canSwitch: boolean;
    reason?:
      | 'unsupported-account'
      | 'guardian-unqualified'
      | 'account-not-ready'
      | 'multiple-devices'
      | 'insufficient-fee';
  };
  feeMaximum?: string;
  reviewToken?: string;
  quoteFailed?: boolean;
}

export type SeedPhraseStatus = 'stored' | 'removing' | 'removed' | 'unavailable';

export interface WalletState {
  /** Non-secret review session. A new unlock or account change invalidates prior consent. */
  unlockId?: string;
  storageUnavailable?: boolean;
  /** Authoritative storage-failure id from `getWalletStorageFailure`, including a volatile id whose disk write failed. */
  storageFailure?: string;
  seedPhraseStatus?: SeedPhraseStatus;
  status: WalletStatus;
  accounts: WalletAccount[]; // Miden sdk might soon export a type for this
  networks: WalletNetwork[];
  settings: WalletSettings | null; // TODO: Do we want settings on the state
  currentAccount: WalletAccount | null; // Miden sdk might soon export a type for this
  ownMnemonic: boolean | null; // TODO: Will be boolean in future if used. For seed phrase logic
}

type NonEmptyArray<T> = [T, ...T[]];
export interface ReadyWalletState extends WalletState {
  status: WalletStatus.Ready;
  accounts: NonEmptyArray<WalletAccount>;
  networks: NonEmptyArray<WalletNetwork>;
  settings: WalletSettings;
  currentAccount: WalletAccount;
}

/**
 * Auth scheme an account uses for signing.
 *
 * Mirrors `@miden-sdk/miden-sdk` `AuthSchemeType` ("falcon" | "ecdsa").
 * For the genesis scheme on a WalletAccount, this stays fixed at account creation.
 */
export type AuthScheme = 'falcon' | 'ecdsa';

/**
 * Key-derivation scheme an account's seed was derived under. Mirrors
 * `KeyDerivation` in `@miden/hd-key`: label `miden seed`, path
 * `m/44'/5063758'/<walletType>'/<authScheme>'/<hdIndex>'`. Fixed at account
 * creation and never mutated, because the derivation decides which on-chain
 * key the seed phrase recovers.
 */
export type KeyDerivation = 'v1';

/**
 * Local reconciliation state of a Guardian account's endpoint vs its on-chain
 * guardian key. 'in-sync': stored endpoint matches on-chain. 'resolving':
 * an out-of-band switch was detected and auto-resolution is in progress.
 * 'needs-user-input': the new operator could not be identified (custom URL) and
 * the user must supply it. Absent until the drift reconciler first writes it.
 */
export type GuardianSyncStatus = 'in-sync' | 'resolving' | 'needs-user-input';

/**
 * Persisted finding that no on-chain signer slot holds the hot key this device
 * holds: another device, most often a seed recovery, rotated the key out and
 * holds the account now. The check is by membership, because the signer set can
 * hold more than one hot key and a membership change moves the slots. The
 * verdict names the local key it was judged against, so it binds to that key
 * alone: a record whose `hotPublicKey` has moved on carries a verdict about a
 * key it no longer uses, and the predicate ignores it.
 */
export interface HotKeyRotatedOutVerdict {
  /** This device's hot key at the time of the check (`WalletAccount.hotPublicKey`). */
  hotPublicKey: string;
  /** Evidence only: a signer commitment the chain named in place of this device's key (the first slot). */
  onChainHotCommitment: string;
  /** Wall-clock time of the check, ms since the epoch. */
  detectedAt: number;
}

/** Built-in guardian provider identity, reverse-mapped from the endpoint. */
export type GuardianProvider = 'open-zeppelin' | 'gateway' | 'lambda-class' | 'custom';

/** dApp-facing guardian info for the connected account. */
export interface GuardianInfo {
  isGuardianAccount: boolean;
  guardianEndpoint: string | null;
  guardianProvider: GuardianProvider | null;
  guardianSyncStatus: 'in-sync' | 'out-of-sync' | null;
}

export interface WalletAccount {
  publicKey: string;
  name: string;
  /**
   * Unix ms of the rename that gave the account its current `name`: the time the user renamed it here, or the
   * rename time of a peer's backup entry that this device applied. The encrypted backup merges names by this time
   * (`nlu`). Absent for a name the account was created with, and for a rename made before this field existed.
   */
  nameUpdatedAt?: number;
  isPublic: boolean;
  type: WalletType;
  hdIndex: number;
  // Set on Guardian accounts created with the 3-key model (hot + cold + guardian).
  // Absent on non-Guardian accounts. A seed-recovered account has no hot key until
  // its rotation lands, and a hot-key-only import has no cold key.
  hotPublicKey?: string;
  coldPublicKey?: string;
  // True for Guardian accounts adopted via seed-phrase recovery — the on-chain
  // hot signer's secret is unrecoverable, so the wallet defers replacement to
  // a user-triggered rotation (banner on the home view). Cleared by Vault.swapHotKey
  // once the cold+guardian-signed update_signers tx lands on-chain.
  requiresHotKeyRotation?: boolean;
  /** Local request a device-role choice belongs to. */
  hotKeyRotationRequest?: string;
  /**
   * Set on adoption through Guardian seed recovery; the detached pending-note
   * recovery (GuardianRecoveryProvider → maybeStartGuardianRecovery) runs once
   * and clears it. Absent on accounts that were not seed-recovered.
   */
  guardianNoteRecoveryPending?: boolean;
  /**
   * Guardian operator endpoint this account is registered with: the
   * authoritative source of truth for endpoint resolution (#408). Set at create /
   * recovery time and updated when the user switches guardians. Per-account so
   * multiple Guardian accounts can live on different operators. Non-Guardian
   * accounts leave this undefined.
   */
  guardianEndpoint?: string;
  /**
   * The operator-wide guardian key commitment the current `guardianEndpoint`
   * corresponds to (the value baked into the account's on-chain
   * `openzeppelin::guardian::public_key` slot at create/switch time). Local
   * baseline for out-of-band-switch detection. Absent on non-Guardian accounts.
   */
  guardianOperatorCommitment?: string;
  /**
   * Version of the guardian BINDING (endpoint + commitment baseline), bumped
   * by every applied binding write (`Vault.updateGuardianBinding`). A writer
   * that snapshotted the account before a rotation carries a dead epoch and
   * its write returns `stale` instead of resurrecting the old operator.
   * Absent means 0 - pre-epoch records need no migration write.
   */
  guardianEpoch?: number;
  /** Reconciliation state; see GuardianSyncStatus. Defaults to 'in-sync'. */
  guardianSyncStatus?: GuardianSyncStatus;
  /**
   * The verdict that another device rotated the account's hot key. See
   * {@link HotKeyRotatedOutVerdict}. Set by the cold-signed signer check in the
   * guardian sync's self-heal and by the direct guardian switch; cleared when
   * this device's key is installed again (`swapHotKey`) or when the stale key is
   * retired for a rotation to this device. Read only through
   * `isHotKeyRotatedOut` in `lib/miden/guardian/sync-guard`.
   */
  hotKeyRotatedOut?: HotKeyRotatedOutVerdict;
  /** Auth scheme this account was created with. See {@link AuthScheme}. */
  authScheme: AuthScheme;
  /** Active scheme of both Wallet keys after a confirmed Guardian signature switch. */
  guardianWalletAuthScheme?: AuthScheme;
  /**
   * Key-derivation scheme this account's seed was derived under. See
   * {@link KeyDerivation}. Absent on imported accounts (`hdIndex: -1`), which
   * have no derivation.
   */
  keyDerivation?: KeyDerivation;
  /**
   * Wallet-derived EVM address (BIP-44 m/44'/60'/{walletTypeIndex}'/0/{hdIndex}),
   * used as the Epoch lending position owner. Stamped at account creation and
   * restore. Absent on importAccountFromPrivateKey accounts. Public data: the
   * matching private key lives AES-GCM-encrypted under the vault key at
   * `accevmsecretkey_<address>` and is only ever decrypted transiently per
   * signing operation.
   */
  evmAddress?: string;
  /**
   * Address of the account's relay key, the deposit address the user sends bridge funds to. Public data. The vault
   * derives the relay key from the stored EVM key (`lib/miden/relay-key/derive.ts`) when it signs and stores no
   * second secret. Absent when the account has no stored EVM key.
   */
  relayEvmAddress?: string;
}

export interface ImportedAccountBackup {
  accountId: string;
  publicKeyCommitment: string;
  authScheme: AuthScheme;
  secretKeyHex: string;
}

export interface WalletBackupMaterial {
  seedPhrase: string;
  accounts: WalletAccount[];
  midenClientDbContent: string;
  walletDbContent: string;
  importedAccounts: ImportedAccountBackup[];
}

export interface WalletNetwork {
  rpcBaseURL: string;
  id: string;
  name: string;
  autoSync: boolean;
}

/**
 * A selectable Guardian provider shown in the Choose-Guardian picker.
 */
export interface GuardianOption {
  id: string;
  name: string;
  operatedBy: string;
  location: string;
  endpoint: Map<MIDEN_NETWORK_NAME, string>; // endpoints for guardian
}

export interface LoadingResponse extends WalletMessageBase {
  type: WalletMessageType.LoadingResponse;
}

export interface NewWalletRequest extends WalletMessageBase {
  type: WalletMessageType.NewWalletRequest;
  password?: string; // Optional for hardware-only wallets (mobile/desktop with Secure Enclave)
  mnemonic?: string;
  ownMnemonic?: boolean;
  walletType: WalletType;
  // Guardian operator endpoint the onboarding flow picked (choose-guardian) or
  // probed (import / recovery), threaded explicitly so a new Guardian account
  // binds to the caller's chosen endpoint. Undefined for non-guardian wallets.
  guardianEndpoint?: string;
  /** Bind the final account before wallet setup completes. */
  accessCode?: string;
}

export interface NewWalletResponse extends WalletMessageBase {
  type: WalletMessageType.NewWalletResponse;
}

/**
 * Seed-less Guardian import: spawn a wallet from a pasted HOT secret key.
 * The account is looked up at the guardian by the key's commitment and
 * adopted; no mnemonic is generated, so the wallet's seed status is
 * 'unavailable' from birth.
 */
export interface NewWalletFromHotKeyRequest extends WalletMessageBase {
  type: WalletMessageType.NewWalletFromHotKeyRequest;
  password?: string; // Optional for hardware-only wallets (mobile/desktop with Secure Enclave)
  /** Two raw scalars in hot:evm order; validated again in the vault. */
  keyPairPayload: string;
  /** Operator picked/probed in onboarding; the network default when absent. */
  guardianEndpoint?: string;
}

export interface NewWalletFromHotKeyResponse extends WalletMessageBase {
  type: WalletMessageType.NewWalletFromHotKeyResponse;
}

export interface UnlockRequest extends WalletMessageBase {
  type: WalletMessageType.UnlockRequest;
  password?: string;
}

export interface UnlockResponse extends WalletMessageBase {
  type: WalletMessageType.UnlockResponse;
}

export interface PlatformUnlockRequest extends WalletMessageBase {
  type: WalletMessageType.PlatformUnlockRequest;
  command: PlatformUnlockCommand;
}

export interface PlatformUnlockResponse extends WalletMessageBase {
  type: WalletMessageType.PlatformUnlockResponse;
  result: PlatformUnlockResult;
}

export interface PlatformResetRequest extends WalletMessageBase {
  type: WalletMessageType.PlatformResetRequest;
  nonce: string;
}

export interface PlatformResetResponse extends WalletMessageBase {
  type: WalletMessageType.PlatformResetResponse;
}

export interface LockRequest extends WalletMessageBase {
  type: WalletMessageType.LockRequest;
}

export interface LockResponse extends WalletMessageBase {
  type: WalletMessageType.LockResponse;
}

export interface CreateAccountRequest extends WalletMessageBase {
  type: WalletMessageType.CreateAccountRequest;
  walletType: WalletType;
  name?: string;
}

export interface CreateAccountResponse extends WalletMessageBase {
  type: WalletMessageType.CreateAccountResponse;
}

export interface UpdateCurrentAccountRequest extends WalletMessageBase {
  type: WalletMessageType.UpdateCurrentAccountRequest;
  accountPublicKey: string;
}

export interface UpdateCurrentAccountResponse extends WalletMessageBase {
  type: WalletMessageType.UpdateCurrentAccountResponse;
}

export interface RevealPublicKeyRequest extends WalletMessageBase {
  type: WalletMessageType.RevealPublicKeyRequest;
  accountPublicKey: string;
}

export interface RevealPublicKeyResponse extends WalletMessageBase {
  type: WalletMessageType.RevealPublicKeyResponse;
  publicKey: string;
}

export interface RevealViewKeyRequest extends WalletMessageBase {
  type: WalletMessageType.RevealViewKeyRequest;
  accountPublicKey: string;
  password: string;
}

export interface RevealViewKeyResponse extends WalletMessageBase {
  type: WalletMessageType.RevealViewKeyResponse;
  viewKey: string;
}

export interface RevealPrivateKeyRequest extends WalletMessageBase {
  type: WalletMessageType.RevealPrivateKeyRequest;
  accountPublicKey: string;
  password?: string;
}

export interface RevealPrivateKeyResponse extends WalletMessageBase {
  type: WalletMessageType.RevealPrivateKeyResponse;
  privateKey: string;
}

export interface ExportAccountFileRequest extends WalletMessageBase {
  type: WalletMessageType.ExportAccountFileRequest;
  accountPublicKey: string;
  password?: string;
}

export interface ExportAccountFileResponse extends WalletMessageBase {
  type: WalletMessageType.ExportAccountFileResponse;
  accountFileBase64: string;
}

export interface RevealHotKeyRequest extends WalletMessageBase {
  type: WalletMessageType.RevealHotKeyRequest;
  accountPublicKey: string;
  password?: string;
}

export interface RevealHotKeyResponse extends WalletMessageBase {
  type: WalletMessageType.RevealHotKeyResponse;
  keyPairPayload: string;
}

export interface RemoveSeedPhraseRequest extends WalletMessageBase {
  type: WalletMessageType.RemoveSeedPhraseRequest;
  password?: string;
}
export interface RemoveSeedPhraseResponse extends WalletMessageBase {
  type: WalletMessageType.RemoveSeedPhraseResponse;
}
export interface ProvideRecoverySeedRequest extends WalletMessageBase {
  type: WalletMessageType.ProvideRecoverySeedRequest;
  action: GuardianRecoveryAction;
  transactionId: string;
  mnemonic: string;
}
export interface ProvideRecoverySeedResponse extends WalletMessageBase {
  type: WalletMessageType.ProvideRecoverySeedResponse;
}
export interface GuardianSignatureSchemeStatusRequest extends WalletMessageBase {
  type: WalletMessageType.GuardianSignatureSchemeStatusRequest;
  accountPublicKey: string;
}
export interface GuardianSignatureSchemeStatusResponse extends WalletMessageBase {
  type: WalletMessageType.GuardianSignatureSchemeStatusResponse;
  status: GuardianSignatureSchemeStatus;
}
export interface SwitchGuardianSignatureSchemeRequest extends WalletMessageBase {
  type: WalletMessageType.SwitchGuardianSignatureSchemeRequest;
  accountPublicKey: string;
  reviewToken: string;
}
export interface SwitchGuardianSignatureSchemeResponse extends WalletMessageBase {
  type: WalletMessageType.SwitchGuardianSignatureSchemeResponse;
  transactionId: string;
}
export interface PrepareRecoveryRequest extends WalletMessageBase {
  type: WalletMessageType.PrepareRecoveryRequest;
  transactionId: string;
}
/**
 * Result of `prepareRecoveryTransaction`. `ready` is false while the pipeline
 * must wait for the seed prompt. `coldPublicKey` is set when the cold key came
 * from that prompt rather than from the account record, so the pipeline can
 * sign with a key that is stored nowhere.
 */
export interface RecoveryPreparation {
  ready: boolean;
  coldPublicKey?: string;
}
export interface PrepareRecoveryResponse extends WalletMessageBase, RecoveryPreparation {
  type: WalletMessageType.PrepareRecoveryResponse;
}
export interface ReleaseRecoveryRequest extends WalletMessageBase {
  type: WalletMessageType.ReleaseRecoveryRequest;
  transactionId: string;
}
export interface ReleaseRecoveryResponse extends WalletMessageBase {
  type: WalletMessageType.ReleaseRecoveryResponse;
}

export interface RevealMnemonicRequest extends WalletMessageBase {
  type: WalletMessageType.RevealMnemonicRequest;
  password?: string;
}

export interface RevealMnemonicResponse extends WalletMessageBase {
  type: WalletMessageType.RevealMnemonicResponse;
  mnemonic: string;
}

export interface ExportWalletBackupMaterialRequest extends WalletMessageBase {
  type: WalletMessageType.ExportWalletBackupMaterialRequest;
  password?: string;
}

export interface ExportWalletBackupMaterialResponse extends WalletMessageBase {
  type: WalletMessageType.ExportWalletBackupMaterialResponse;
  material: WalletBackupMaterial;
}

export interface RemoveAccountRequest extends WalletMessageBase {
  type: WalletMessageType.RemoveAccountRequest;
  accountPublicKey: string;
  password: string;
}

export interface RemoveAccountResponse extends WalletMessageBase {
  type: WalletMessageType.RemoveAccountResponse;
}

export interface EditAccountRequest extends WalletMessageBase {
  type: WalletMessageType.EditAccountRequest;
  accountPublicKey: string;
  name: string;
}

export interface EditAccountResponse extends WalletMessageBase {
  type: WalletMessageType.EditAccountResponse;
}

export interface ImportAccountRequest extends WalletMessageBase {
  type: WalletMessageType.ImportAccountRequest;
  privateKey: string;
  name?: string;
}

export interface ImportAccountResponse extends WalletMessageBase {
  type: WalletMessageType.ImportAccountResponse;
  accountPublicKey: string;
}

export interface ImportWatchOnlyAccountRequest extends WalletMessageBase {
  type: WalletMessageType.ImportWatchOnlyAccountRequest;
  viewKey: string;
}

export interface ImportWatchOnlyAccountResponse extends WalletMessageBase {
  type: WalletMessageType.ImportWatchOnlyAccountResponse;
}

export interface ImportMnemonicAccountRequest extends WalletMessageBase {
  type: WalletMessageType.ImportMnemonicAccountRequest;
  mnemonic: string;
  password?: string;
  derivationPath?: string;
}

export interface ImportMnemonicAccountResponse extends WalletMessageBase {
  type: WalletMessageType.ImportMnemonicAccountResponse;
}

export interface UpdateSettingsRequest extends WalletMessageBase {
  type: WalletMessageType.UpdateSettingsRequest;
  settings: Partial<WalletSettings>;
}

// TODO: Pull this out somewhere and make it more generalizable
export interface WalletSettings {
  contacts?: WalletContact[];
}

export interface WalletContact {
  address: string;
  name: string;
  /**
   * Destination network a `0x` contact is for (a bridge network id, e.g. `sepolia`). The same
   * `0x` address is valid on every EVM chain, so the contact remembers which one; a Miden address
   * carries its own network and leaves this unset.
   */
  network?: string;
  addedAt?: number;
  accountInWallet?: boolean;
  isPublic?: boolean;
  sharedSecret?: string;
}

export interface UpdateSettingsResponse extends WalletMessageBase {
  type: WalletMessageType.UpdateSettingsResponse;
}

export interface GetSpendingLimitRequest extends WalletMessageBase {
  type: WalletMessageType.GetSpendingLimitRequest;
  accountId: string;
}

export interface GetSpendingLimitResponse extends WalletMessageBase {
  type: WalletMessageType.GetSpendingLimitResponse;
  configuration?: PersistedSpendingLimit;
}

export interface SaveSpendingLimitRequest extends WalletMessageBase {
  type: WalletMessageType.SaveSpendingLimitRequest;
  draft: SerializedSpendingLimitDraft;
  observedRevision?: string;
  strictlyAuthenticated: boolean;
}

export interface SaveSpendingLimitResponse extends WalletMessageBase {
  type: WalletMessageType.SaveSpendingLimitResponse;
  configuration?: PersistedSpendingLimit;
}

export interface SerializedSpend {
  faucetId: string;
  amount: string;
}

export interface AssessSpendingLimitRequest extends WalletMessageBase {
  type: WalletMessageType.AssessSpendingLimitRequest;
  accountId: string;
  spends: SerializedSpend[];
}

export interface AssessSpendingLimitResponse extends WalletMessageBase {
  type: WalletMessageType.AssessSpendingLimitResponse;
  assessment?: SerializedSpendingLimitAssessment;
}

export interface GetStrictAuthenticationProtectorsRequest extends WalletMessageBase {
  type: WalletMessageType.GetStrictAuthenticationProtectorsRequest;
}

export interface GetStrictAuthenticationProtectorsResponse extends WalletMessageBase {
  type: WalletMessageType.GetStrictAuthenticationProtectorsResponse;
  protectors: StrictAuthenticationProtectors;
}

export interface VerifyStrictActionAuthenticationRequest extends WalletMessageBase {
  type: WalletMessageType.VerifyStrictActionAuthenticationRequest;
  credential?: string;
  purpose: AuthPurpose;
}

export interface VerifyStrictActionAuthenticationResponse extends WalletMessageBase {
  type: WalletMessageType.VerifyStrictActionAuthenticationResponse;
}

export interface SignTransactionRequest extends WalletMessageBase {
  type: WalletMessageType.SignTransactionRequest;
  publicKey: string;
  signingInputs: string;
}

export interface SignTransactionResponse extends WalletMessageBase {
  type: WalletMessageType.SignTransactionResponse;
  signature: string;
}

export interface SignWordRequest extends WalletMessageBase {
  transactionId?: string;
  rotationProposal?: true;
  type: WalletMessageType.SignWordRequest;
  publicKey: string;
  wordHex: string;
}

export interface SignWordResponse extends WalletMessageBase {
  type: WalletMessageType.SignWordResponse;
  signature: string;
}

/**
 * Signing operations for the wallet-derived EVM account. All fields are
 * 0x-hex strings — BigInt-bearing structures are pre-serialized (transaction)
 * or pre-hashed (typed data) on the frontend because BigInt does not survive
 * intercom JSON. The three ops map 1:1 to the viem `toAccount` CustomSource
 * callbacks that back the frontend WalletClient.
 */
export type SignEvmOperation =
  | { op: 'transaction'; serializedTransaction: `0x${string}` }
  | { op: 'typed-data'; digest: `0x${string}` }
  | { op: 'message'; messageHex: `0x${string}` };

export interface SignEvmRequest extends WalletMessageBase {
  type: WalletMessageType.SignEvmRequest;
  /** Miden bech32 WalletAccount.publicKey selecting whose EVM key signs. */
  accountPublicKey: string;
  operation: SignEvmOperation;
}

export interface SignEvmResponse extends WalletMessageBase {
  type: WalletMessageType.SignEvmResponse;
  /** Signed serialized tx (op 'transaction') or 65-byte signature hex. */
  result: `0x${string}`;
}

/** One call of a relay batch. `value` is a decimal string, `data` is hex. */
export interface RelaySignCall {
  to: string;
  value: string;
  data: `0x${string}`;
}

/**
 * What the relay key of an account may sign (`lib/miden/relay-key/sign-rules.ts`). Big integers are decimal strings.
 * The request names no delegate contract and no executor: the backend takes them from its config, and builds the
 * signed bytes itself. `batchNonce` is the full Calibur nonce, `deadline` is in unix seconds.
 */
export type RelaySignRequest =
  | { op: 'authorization'; chainId: number; nonce: number }
  | {
      op: 'batch';
      chainId: number;
      calls: RelaySignCall[];
      batchNonce: string;
      salt: `0x${string}`;
      deadline: number;
    };

/** A signed EIP-7702 authorization of the relay key. `address` is the delegate: the pinned Calibur. */
export interface RelaySignedAuthorization {
  address: `0x${string}`;
  chainId: number;
  nonce: number;
  r: `0x${string}`;
  s: `0x${string}`;
  yParity: 0 | 1;
}

export type RelaySignResult =
  | { op: 'authorization'; authorization: RelaySignedAuthorization }
  | { op: 'batch'; digest: `0x${string}`; signature: `0x${string}` };

export interface SignRelayRequest extends WalletMessageBase {
  type: WalletMessageType.SignRelayRequest;
  /** Miden bech32 WalletAccount.publicKey selecting whose relay key signs. */
  accountPublicKey: string;
  request: RelaySignRequest;
}

export interface SignRelayResponse extends WalletMessageBase {
  type: WalletMessageType.SignRelayResponse;
  result: RelaySignResult;
}

export interface GetBorrowLoanAddressRequest extends WalletMessageBase {
  type: WalletMessageType.GetBorrowLoanAddressRequest;
  /** Miden bech32 WalletAccount.publicKey of the account that owns the loan. */
  accountPublicKey: string;
  loanIndex: number;
}

export interface GetBorrowLoanAddressResponse extends WalletMessageBase {
  type: WalletMessageType.GetBorrowLoanAddressResponse;
  address: `0x${string}`;
}

/**
 * The parts of an Epoch compact that the backend cannot know itself, as decimal strings. An Epoch deposit call holds
 * only the hash of its compact, which hides the Miden recipient. The backend builds the whole compact from these
 * values, its own config and the account, and signs the deposit only when the hash is the same.
 */
export interface BorrowEpochClaim {
  nonce: string;
  /** Unix seconds. */
  expires: string;
  /** The smallest amount that arrives on Miden, in base units of the faucet. */
  minTokenOut: string;
}

/**
 * Sign with the key of one Borrow loan. The backend reads the request as untrusted JSON and signs only the calls that
 * a loan needs (`lib/miden/borrow-key/sign-rules.ts`).
 */
export interface SignBorrowLoanRequest extends WalletMessageBase {
  type: WalletMessageType.SignBorrowLoanRequest;
  accountPublicKey: string;
  loanIndex: number;
  request: RelaySignRequest;
  /** Required when the batch has an Epoch deposit. */
  epochClaim?: BorrowEpochClaim;
}

export interface SignBorrowLoanResponse extends WalletMessageBase {
  type: WalletMessageType.SignBorrowLoanResponse;
  result: RelaySignResult;
}

export interface PerpsEnsureAgentResult {
  agentAddress: `0x${string}`;
  approveAgentAction?: Extract<HyperliquidUserActionPayload, { type: 'approveAgent' }>;
  signature?: HyperliquidWireSignature;
  nonce?: number;
  alreadyApproved: boolean;
}

export interface PerpsSignL1ActionResult {
  signature: HyperliquidWireSignature;
  nonce: number;
  rawHex: `0x${string}`;
  agentAddress: `0x${string}`;
}

export interface PerpsSignUserActionResult {
  action: HyperliquidUserActionPayload;
  signature: HyperliquidWireSignature;
  nonce: number;
  rawHex: `0x${string}`;
  burnerAddress: `0x${string}`;
}

export interface PerpsDiscoveredBurnerInput {
  index: number;
  activatedOnHyperCore?: boolean;
}

export interface PerpsListBurnersRequest extends WalletMessageBase {
  type: WalletMessageType.PerpsListBurnersRequest;
  accountPublicKey: string;
}

export interface PerpsListBurnersResponse extends WalletMessageBase {
  type: WalletMessageType.PerpsListBurnersResponse;
  burners: PerpsBurnerMetadata[];
}

export interface PerpsCreateBurnerRequest extends WalletMessageBase {
  type: WalletMessageType.PerpsCreateBurnerRequest;
  accountPublicKey: string;
  alias?: string;
}

export interface PerpsCreateBurnerResponse extends WalletMessageBase {
  type: WalletMessageType.PerpsCreateBurnerResponse;
  burner: PerpsBurnerMetadata;
}

export interface PerpsRenameBurnerRequest extends WalletMessageBase {
  type: WalletMessageType.PerpsRenameBurnerRequest;
  accountPublicKey: string;
  burnerIndex: number;
  alias: string;
}

export interface PerpsRenameBurnerResponse extends WalletMessageBase {
  type: WalletMessageType.PerpsRenameBurnerResponse;
  burners: PerpsBurnerMetadata[];
}

export interface PerpsRestoreBurnersRequest extends WalletMessageBase {
  type: WalletMessageType.PerpsRestoreBurnersRequest;
  accountPublicKey: string;
  discovered: PerpsDiscoveredBurnerInput[];
}

export interface PerpsRestoreBurnersResponse extends WalletMessageBase {
  type: WalletMessageType.PerpsRestoreBurnersResponse;
  burners: PerpsBurnerMetadata[];
}

export interface PerpsPreviewBurnerAddressesRequest extends WalletMessageBase {
  type: WalletMessageType.PerpsPreviewBurnerAddressesRequest;
  accountPublicKey: string;
  startIndex: number;
  count: number;
}

export interface PerpsPreviewBurnerAddressesResponse extends WalletMessageBase {
  type: WalletMessageType.PerpsPreviewBurnerAddressesResponse;
  addresses: Array<{ index: number; address: `0x${string}` }>;
}

export interface PerpsEnsureAgentRequest extends WalletMessageBase {
  type: WalletMessageType.PerpsEnsureAgentRequest;
  accountPublicKey: string;
  burnerIndex: number;
  forceRotate?: boolean;
}

export interface PerpsEnsureAgentResponse extends WalletMessageBase {
  type: WalletMessageType.PerpsEnsureAgentResponse;
  result: PerpsEnsureAgentResult;
}

export interface PerpsMarkAgentApprovedRequest extends WalletMessageBase {
  type: WalletMessageType.PerpsMarkAgentApprovedRequest;
  accountPublicKey: string;
  burnerIndex: number;
  agentAddress: `0x${string}`;
}

export interface PerpsMarkAgentApprovedResponse extends WalletMessageBase {
  type: WalletMessageType.PerpsMarkAgentApprovedResponse;
}

export interface PerpsSignL1ActionRequest extends WalletMessageBase {
  type: WalletMessageType.PerpsSignL1ActionRequest;
  accountPublicKey: string;
  burnerIndex: number;
  action: Record<string, unknown>;
  vaultAddress?: `0x${string}`;
  expiresAfter?: number;
}

export interface PerpsSignL1ActionResponse extends WalletMessageBase {
  type: WalletMessageType.PerpsSignL1ActionResponse;
  result: PerpsSignL1ActionResult;
}

export interface PerpsSignUserActionRequest extends WalletMessageBase {
  type: WalletMessageType.PerpsSignUserActionRequest;
  accountPublicKey: string;
  burnerIndex: number;
  action: HyperliquidUserActionPayload;
  credential?: string;
  platformCredential?: PlatformAuthCredential;
  authPurpose?: AuthPurpose;
}

export interface PerpsSignUserActionResponse extends WalletMessageBase {
  type: WalletMessageType.PerpsSignUserActionResponse;
  result: PerpsSignUserActionResult;
}

export interface PerpsSignBurnerEvmOpRequest extends WalletMessageBase {
  type: WalletMessageType.PerpsSignBurnerEvmOpRequest;
  accountPublicKey: string;
  burnerIndex: number;
  request: RelaySignRequest;
}

export interface PerpsSignBurnerEvmOpResponse extends WalletMessageBase {
  type: WalletMessageType.PerpsSignBurnerEvmOpResponse;
  result: RelaySignResult;
}

export type PredictionsEnsureAgentResult = PerpsEnsureAgentResult;
export type PredictionsSignL1ActionResult = PerpsSignL1ActionResult;
export type PredictionsSignUserActionResult = PerpsSignUserActionResult;
export type PredictionsDiscoveredBurnerInput = PerpsDiscoveredBurnerInput;

export interface PredictionsListBurnersRequest extends WalletMessageBase {
  type: WalletMessageType.PredictionsListBurnersRequest;
  accountPublicKey: string;
}

export interface PredictionsListBurnersResponse extends WalletMessageBase {
  type: WalletMessageType.PredictionsListBurnersResponse;
  burners: PredictionsBurnerMetadata[];
}

export interface PredictionsCreateBurnerRequest extends WalletMessageBase {
  type: WalletMessageType.PredictionsCreateBurnerRequest;
  accountPublicKey: string;
  alias?: string;
}

export interface PredictionsCreateBurnerResponse extends WalletMessageBase {
  type: WalletMessageType.PredictionsCreateBurnerResponse;
  burner: PredictionsBurnerMetadata;
}

export interface PredictionsRenameBurnerRequest extends WalletMessageBase {
  type: WalletMessageType.PredictionsRenameBurnerRequest;
  accountPublicKey: string;
  burnerIndex: number;
  alias: string;
}

export interface PredictionsRenameBurnerResponse extends WalletMessageBase {
  type: WalletMessageType.PredictionsRenameBurnerResponse;
  burners: PredictionsBurnerMetadata[];
}

export interface PredictionsRestoreBurnersRequest extends WalletMessageBase {
  type: WalletMessageType.PredictionsRestoreBurnersRequest;
  accountPublicKey: string;
  discovered: PredictionsDiscoveredBurnerInput[];
}

export interface PredictionsRestoreBurnersResponse extends WalletMessageBase {
  type: WalletMessageType.PredictionsRestoreBurnersResponse;
  burners: PredictionsBurnerMetadata[];
}

export interface PredictionsPreviewBurnerAddressesRequest extends WalletMessageBase {
  type: WalletMessageType.PredictionsPreviewBurnerAddressesRequest;
  accountPublicKey: string;
  startIndex: number;
  count: number;
}

export interface PredictionsPreviewBurnerAddressesResponse extends WalletMessageBase {
  type: WalletMessageType.PredictionsPreviewBurnerAddressesResponse;
  addresses: Array<{ index: number; address: `0x${string}` }>;
}

export interface PredictionsEnsureAgentRequest extends WalletMessageBase {
  type: WalletMessageType.PredictionsEnsureAgentRequest;
  accountPublicKey: string;
  burnerIndex: number;
  forceRotate?: boolean;
}

export interface PredictionsEnsureAgentResponse extends WalletMessageBase {
  type: WalletMessageType.PredictionsEnsureAgentResponse;
  result: PredictionsEnsureAgentResult;
}

export interface PredictionsMarkAgentApprovedRequest extends WalletMessageBase {
  type: WalletMessageType.PredictionsMarkAgentApprovedRequest;
  accountPublicKey: string;
  burnerIndex: number;
  agentAddress: `0x${string}`;
}

export interface PredictionsMarkAgentApprovedResponse extends WalletMessageBase {
  type: WalletMessageType.PredictionsMarkAgentApprovedResponse;
}

export interface PredictionsSignL1ActionRequest extends WalletMessageBase {
  type: WalletMessageType.PredictionsSignL1ActionRequest;
  accountPublicKey: string;
  burnerIndex: number;
  action: Record<string, unknown>;
  vaultAddress?: `0x${string}`;
  expiresAfter?: number;
}

export interface PredictionsSignL1ActionResponse extends WalletMessageBase {
  type: WalletMessageType.PredictionsSignL1ActionResponse;
  result: PredictionsSignL1ActionResult;
}

export interface PredictionsSignUserActionRequest extends WalletMessageBase {
  type: WalletMessageType.PredictionsSignUserActionRequest;
  accountPublicKey: string;
  burnerIndex: number;
  action: HyperliquidUserActionPayload;
  credential?: string;
  platformCredential?: PlatformAuthCredential;
}

export interface PredictionsSignUserActionResponse extends WalletMessageBase {
  type: WalletMessageType.PredictionsSignUserActionResponse;
  result: PredictionsSignUserActionResult;
}

export interface PredictionsSignBurnerEvmOpRequest extends WalletMessageBase {
  type: WalletMessageType.PredictionsSignBurnerEvmOpRequest;
  accountPublicKey: string;
  burnerIndex: number;
  request: RelaySignRequest;
}

export interface PredictionsSignBurnerEvmOpResponse extends WalletMessageBase {
  type: WalletMessageType.PredictionsSignBurnerEvmOpResponse;
  result: RelaySignResult;
}

export interface ShieldTransitAccountRecord {
  transitIndex: number;
  hdIndex: number;
  accountId: string;
  createdAt: number;
}

export interface ShieldTransitRingStatus {
  enabled: boolean;
  reason?: 'seed_removed' | 'mainnet_invite_only';
  accounts: ShieldTransitAccountRecord[];
}

export interface ShieldBurnerPatch {
  mode?: ShieldBurnerMode;
  chainId?: number;
  dirtyApprovals?: boolean;
  activeApprovals?: IShieldBurner['activeApprovals'];
  lastActiveAt?: number;
  expectedEpoch?: number;
  expectedAddress?: `0x${string}`;
}

export interface ShieldSignedMessageResult {
  signature: `0x${string}`;
  erc1271Signature: `0x${string}`;
  address: `0x${string}`;
}

export interface ShieldGetOrCreateBurnerRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldGetOrCreateBurnerRequest;
  accountPublicKey: string;
  origin: string;
  chainId: number;
  mode?: ShieldBurnerMode;
}

export interface ShieldGetOrCreateBurnerResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldGetOrCreateBurnerResponse;
  burner: IShieldBurner;
}

export interface ShieldRotateBurnerRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldRotateBurnerRequest;
  accountPublicKey: string;
  origin: string;
  chainId: number;
}

export interface ShieldRotateBurnerResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldRotateBurnerResponse;
  burner: IShieldBurner;
}

export interface ShieldRetireBurnerRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldRetireBurnerRequest;
  accountPublicKey: string;
  origin: string;
}

export interface ShieldRetireBurnerResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldRetireBurnerResponse;
  burner: IShieldBurner;
}

export interface ShieldListBurnersRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldListBurnersRequest;
  accountPublicKey: string;
  includeRetired?: boolean;
}

export interface ShieldListBurnersResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldListBurnersResponse;
  burners: IShieldBurner[];
}

export interface ShieldUpdateBurnerRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldUpdateBurnerRequest;
  accountPublicKey: string;
  origin: string;
  patch: ShieldBurnerPatch;
}

export interface ShieldUpdateBurnerResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldUpdateBurnerResponse;
  burner: IShieldBurner;
}

export interface ShieldDerivePreviewRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldDerivePreviewRequest;
  accountPublicKey: string;
  startSiteIndex: number;
  siteCount: number;
  epochsPerSite: number;
  startEpoch?: number;
}

export interface ShieldDerivePreviewResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldDerivePreviewResponse;
  addresses: Array<{ siteIndex: number; epoch: number; address: `0x${string}` }>;
}

export interface ShieldSignEvmOpRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldSignEvmOpRequest;
  accountPublicKey: string;
  origin: string;
  chainId: number;
  request: RelaySignRequest;
}

export interface ShieldSignEvmOpResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldSignEvmOpResponse;
  result: RelaySignResult;
}

export interface ShieldSignPersonalMessageRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldSignPersonalMessageRequest;
  accountPublicKey: string;
  origin: string;
  message: string;
}

export interface ShieldSignPersonalMessageResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldSignPersonalMessageResponse;
  result: ShieldSignedMessageResult;
}

export interface ShieldSignTypedDataRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldSignTypedDataRequest;
  accountPublicKey: string;
  origin: string;
  chainId: number;
  typedData: unknown;
}

export interface ShieldSignTypedDataResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldSignTypedDataResponse;
  result: ShieldSignedMessageResult;
}

export interface ShieldGetTransitRingStatusRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldGetTransitRingStatusRequest;
  accountPublicKey: string;
}

export interface ShieldGetTransitRingStatusResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldGetTransitRingStatusResponse;
  status: ShieldTransitRingStatus;
}

export interface ShieldEnsureTransitRingRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldEnsureTransitRingRequest;
  accountPublicKey: string;
}

export interface ShieldEnsureTransitRingResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldEnsureTransitRingResponse;
  status: ShieldTransitRingStatus;
}

export interface ShieldTabStateUpdated extends WalletMessageBase {
  type: WalletMessageType.ShieldTabStateUpdated;
  state: ShieldTabStateSnapshot;
}

export interface ShieldGetActiveTabStateRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldGetActiveTabStateRequest;
  accountPublicKey?: string;
}

export interface ShieldGetActiveTabStateResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldGetActiveTabStateResponse;
  state: ShieldTabStateSnapshot;
}

export interface ShieldSetSidePanelOpenRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldSetSidePanelOpenRequest;
  open: boolean;
}

export interface ShieldSetSidePanelOpenResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldSetSidePanelOpenResponse;
}

export interface ShieldResolveConfirmRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldResolveConfirmRequest;
  confirmId: string;
  approved: boolean;
  clampedCalls?: Array<{ to: `0x${string}`; value: string; data: `0x${string}` }>;
}

export interface ShieldResolveConfirmResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldResolveConfirmResponse;
  resolved: boolean;
}

export interface ShieldGetPendingConfirmRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldGetPendingConfirmRequest;
  confirmId: string;
}

export interface ShieldGetPendingConfirmResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldGetPendingConfirmResponse;
  confirm: ShieldPendingConfirmView | null;
}

export interface ShieldConnectTabRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldConnectTabRequest;
  accountPublicKey: string;
  origin: string;
  chainId?: number;
  mode?: ShieldBurnerMode;
}

export interface ShieldConnectTabResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldConnectTabResponse;
  state: ShieldTabStateSnapshot;
}

export interface ShieldDisconnectTabRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldDisconnectTabRequest;
  origin: string;
}

export interface ShieldDisconnectTabResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldDisconnectTabResponse;
  state: ShieldTabStateSnapshot;
}

export interface ShieldSwitchChainRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldSwitchChainRequest;
  accountPublicKey: string;
  origin: string;
  chainId: number;
}

export interface ShieldSwitchChainResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldSwitchChainResponse;
  state: ShieldTabStateSnapshot;
}

export interface ShieldSetModeRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldSetModeRequest;
  accountPublicKey: string;
  origin: string;
  mode: ShieldBurnerMode;
}

export interface ShieldSetModeResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldSetModeResponse;
  state: ShieldTabStateSnapshot;
}

export interface ShieldSubmitInternalBatchRequest extends WalletMessageBase {
  type: WalletMessageType.ShieldSubmitInternalBatchRequest;
  accountPublicKey: string;
  origin: string;
  chainId: number;
  calls: Array<{ to: `0x${string}`; value: string; data: `0x${string}` }>;
  target?: { siteIndex: number; epoch: number };
}

export interface ShieldSubmitInternalBatchResponse extends WalletMessageBase {
  type: WalletMessageType.ShieldSubmitInternalBatchResponse;
  jobId: `0x${string}`;
  txHash: `0x${string}`;
}

export interface StageEphemeralClaimSecretRequest extends WalletMessageBase {
  type: WalletMessageType.StageEphemeralClaimSecretRequest;
  txId: string;
  secretBase64: string;
  fallbackCandidates?: Array<{ link: IConsumeClaimPacketLink; secretBase64: string }>;
}

export interface StageEphemeralClaimSecretResponse extends WalletMessageBase {
  type: WalletMessageType.StageEphemeralClaimSecretResponse;
}

export interface DeleteEphemeralClaimSecretRequest extends WalletMessageBase {
  type: WalletMessageType.DeleteEphemeralClaimSecretRequest;
  txId: string;
}

export interface DeleteEphemeralClaimSecretResponse extends WalletMessageBase {
  type: WalletMessageType.DeleteEphemeralClaimSecretResponse;
}

export interface QueueClaimPacketCreateRequest extends WalletMessageBase {
  type: WalletMessageType.QueueClaimPacketCreateRequest;
  input: BuildClaimPacketCreateInput;
  options?: ClaimPacketCreateOptions;
}

export interface QueueClaimPacketCreateResponse extends WalletMessageBase {
  type: WalletMessageType.QueueClaimPacketCreateResponse;
  result: QueuedClaimPacketCreateResult;
}

export interface GetClaimPacketSyncHeightRequest extends WalletMessageBase {
  type: WalletMessageType.GetClaimPacketSyncHeightRequest;
}

export interface GetClaimPacketSyncHeightResponse extends WalletMessageBase {
  type: WalletMessageType.GetClaimPacketSyncHeightResponse;
  syncHeight: number;
}

export interface PersistNewHotKeyRequest extends WalletMessageBase {
  type: WalletMessageType.PersistNewHotKeyRequest;
  newHotPubKey: string;
  newHotCiphertext: string;
}

export interface PersistNewHotKeyResponse extends WalletMessageBase {
  type: WalletMessageType.PersistNewHotKeyResponse;
}

export interface SwapHotKeyRequest extends WalletMessageBase {
  type: WalletMessageType.SwapHotKeyRequest;
  accountPublicKey: string;
  newHotPubKey: string;
  expectedHotPubKey?: string | null;
}

export interface SwapHotKeyResponse extends WalletMessageBase {
  type: WalletMessageType.SwapHotKeyResponse;
}

export interface ImportHotKeyPairRequest extends WalletMessageBase {
  type: WalletMessageType.ImportHotKeyPairRequest;
  accountPublicKey: string;
  keyPairPayload: string;
}

export interface ImportHotKeyPairResponse extends WalletMessageBase {
  type: WalletMessageType.ImportHotKeyPairResponse;
}

export interface SetGuardianEndpointRequest extends WalletMessageBase {
  type: WalletMessageType.SetGuardianEndpointRequest;
  accountPublicKey: string;
  guardianEndpoint: string;
}

export interface SetGuardianEndpointResponse extends WalletMessageBase {
  type: WalletMessageType.SetGuardianEndpointResponse;
}

/**
 * The conditional rollback the pending-rotation recheck performs when the node
 * reports a submitted guardian switch discarded. `discardedEndpoint` is the
 * target of the rotation being rolled back - the backend refuses the write
 * unless the account still names it, so a rollback whose evidence is half an
 * hour old cannot clobber a binding something authoritative has since moved.
 */
export interface RevertGuardianEndpointRequest extends WalletMessageBase {
  type: WalletMessageType.RevertGuardianEndpointRequest;
  accountPublicKey: string;
  discardedEndpoint: string;
  revertTo: string;
}

export interface RevertGuardianEndpointResponse extends WalletMessageBase {
  type: WalletMessageType.RevertGuardianEndpointResponse;
  outcome: 'reverted' | 'superseded' | 'stale';
}

export interface SetGuardianOperatorCommitmentRequest extends WalletMessageBase {
  type: WalletMessageType.SetGuardianOperatorCommitmentRequest;
  accountPublicKey: string;
  guardianOperatorCommitment: string;
}

export interface SetGuardianOperatorCommitmentResponse extends WalletMessageBase {
  type: WalletMessageType.SetGuardianOperatorCommitmentResponse;
}

export interface SetGuardianSyncStatusRequest extends WalletMessageBase {
  type: WalletMessageType.SetGuardianSyncStatusRequest;
  accountPublicKey: string;
  guardianSyncStatus: GuardianSyncStatus;
}

export interface SetGuardianSyncStatusResponse extends WalletMessageBase {
  type: WalletMessageType.SetGuardianSyncStatusResponse;
}

/**
 * Persist the rotated-out verdict (see {@link HotKeyRotatedOutVerdict}). The
 * write lands only while the stored `hotPublicKey` is still `hotPublicKey`.
 */
export interface MarkHotKeyRotatedOutRequest extends WalletMessageBase {
  type: WalletMessageType.MarkHotKeyRotatedOutRequest;
  accountPublicKey: string;
  hotPublicKey: string;
  onChainHotCommitment: string;
}

export interface MarkHotKeyRotatedOutResponse extends WalletMessageBase {
  type: WalletMessageType.MarkHotKeyRotatedOutResponse;
}

/**
 * The event that asks for an encrypted-backup refresh (wallet-api). Each event
 * reads only its own features: `unlock` and `foreground` read the storage index
 * and every changed feature, `address-book` and `contacts-changed` the contacts
 * (the second after a local contacts write, so the change uploads at once),
 * `activity-open` and `guardian-adopt` the history, and `transaction-completed`
 * uploads the history.
 */
export type BackupRefreshReason =
  | 'unlock'
  | 'foreground'
  | 'address-book'
  | 'contacts-changed'
  | 'account-renamed'
  | 'activity-open'
  | 'guardian-adopt'
  | 'transaction-completed'
  | 'badges-open'
  | 'badges-changed';

/**
 * What a backup refresh did. `disabled` (off mainnet or no base URL), `locked`
 * and `no-sync-key` are normal states; `failed` is logged in the backend;
 * `updated` means local data changed or the server acknowledged a change.
 */
export type BackupRefreshOutcome = 'disabled' | 'locked' | 'no-sync-key' | 'failed' | 'unchanged' | 'updated';

export interface BackupRefreshRequest extends WalletMessageBase {
  type: WalletMessageType.BackupRefreshRequest;
  reason: BackupRefreshReason;
  badgeWitnesses?: Partial<Record<import('lib/badges/types').BadgeId, import('lib/badges/types').BadgeWitness>>;
}

export interface BackupRefreshResponse extends WalletMessageBase {
  type: WalletMessageType.BackupRefreshResponse;
  outcome: BackupRefreshOutcome;
}

/** Delete the backup profile and every entry on the server, then the local backup records. */
export interface BackupDeleteProfileRequest extends WalletMessageBase {
  type: WalletMessageType.BackupDeleteProfileRequest;
}

export interface BackupDeleteProfileResponse extends WalletMessageBase {
  type: WalletMessageType.BackupDeleteProfileResponse;
  outcome: BackupRefreshOutcome;
}

/**
 * Make this device the account's main one again: drop the rotated-out hot key
 * and flag the account for a hot-key rotation (`requiresHotKeyRotation`), which
 * `HotKeyRotationGate` then runs. Refused unless the stored `hotPublicKey` is
 * still `expectedHotPubKey`.
 */
export interface RetireRotatedOutHotKeyRequest extends WalletMessageBase {
  type: WalletMessageType.RetireRotatedOutHotKeyRequest;
  accountPublicKey: string;
  expectedHotPubKey: string;
}

export interface RetireRotatedOutHotKeyResponse extends WalletMessageBase {
  type: WalletMessageType.RetireRotatedOutHotKeyResponse;
}

export interface CheckGuardianDriftRequest extends WalletMessageBase {
  type: WalletMessageType.CheckGuardianDriftRequest;
  accountPublicKey: string;
}

export interface CheckGuardianDriftResponse extends WalletMessageBase {
  type: WalletMessageType.CheckGuardianDriftResponse;
  guardianSyncStatus: GuardianSyncStatus;
}

export interface ApplyUserGuardianEndpointRequest extends WalletMessageBase {
  type: WalletMessageType.ApplyUserGuardianEndpointRequest;
  accountPublicKey: string;
  guardianEndpoint: string;
}

/**
 * Why applying a user-typed guardian endpoint did or did not stick.
 *
 * Not a boolean, because the banner that offers this repair accuses the URL
 * the user typed when it fails, and only `'mismatch'` is evidence against it.
 * `'unreachable'` (no answer, or an answer carrying no commitment) is a fact
 * about the network, not about the URL.
 */
export type ApplyUserEndpointOutcome = 'applied' | 'mismatch' | 'unreachable' | 'no-onchain-guardian' | 'stale';

export interface ApplyUserGuardianEndpointResponse extends WalletMessageBase {
  type: WalletMessageType.ApplyUserGuardianEndpointResponse;
  outcome: ApplyUserEndpointOutcome;
}

export interface StartGuardianRecoveryRequest extends WalletMessageBase {
  type: WalletMessageType.StartGuardianRecoveryRequest;
  accountPublicKey: string;
}

export interface StartGuardianRecoveryResponse extends WalletMessageBase {
  type: WalletMessageType.StartGuardianRecoveryResponse;
  started: boolean;
}

export interface GetPublicKeyForCommitmentRequest extends WalletMessageBase {
  type: WalletMessageType.GetPublicKeyForCommitmentRequest;
  commitment: string;
}

export interface GetPublicKeyForCommitmentResponse extends WalletMessageBase {
  type: WalletMessageType.GetPublicKeyForCommitmentResponse;
  publicKey: string;
}

export interface GetAuthSecretKeyRequest extends WalletMessageBase {
  type: WalletMessageType.GetAuthSecretKeyRequest;
  key: string;
}

export interface GetAuthSecretKeyResponse extends WalletMessageBase {
  type: WalletMessageType.GetAuthSecretKeyResponse;
  key: string;
}

export interface GetClaimPacketSecretRequest extends WalletMessageBase {
  type: WalletMessageType.GetClaimPacketSecretRequest;
  packId: string;
}

export interface GetClaimPacketSecretResponse extends WalletMessageBase {
  type: WalletMessageType.GetClaimPacketSecretResponse;
  bundle: ClaimPacketSecretBundle | null;
}

export interface ConfirmationRequest extends WalletMessageBase {
  type: WalletMessageType.ConfirmationRequest;
  id: string;
  confirmed: boolean;
  modifiedTotalFee?: number;
  modifiedStorageLimit?: number;
}

export interface ConfirmationResponse extends WalletMessageBase {
  type: WalletMessageType.ConfirmationResponse;
}

export interface PageRequest extends WalletMessageBase {
  type: WalletMessageType.PageRequest;
  origin: string;
  payload: any;
  beacon?: boolean;
  encrypted?: boolean;
}

export interface PageResponse extends WalletMessageBase {
  type: WalletMessageType.PageResponse;
  payload: any;
  encrypted?: boolean;
}

export interface DAppGetPayloadRequest extends WalletMessageBase {
  type: WalletMessageType.DAppGetPayloadRequest;
  id: string;
}

export interface DAppGetPayloadResponse<T> extends WalletMessageBase {
  type: WalletMessageType.DAppGetPayloadResponse;
  payload: T;
}

export interface DAppPermConfirmationRequest extends WalletMessageBase {
  type: WalletMessageType.DAppPermConfirmationRequest;
  id: string;
  confirmed: boolean;
  accountPublicKey: string;
}

export interface DAppPermConfirmationResponse extends WalletMessageBase {
  type: WalletMessageType.DAppPermConfirmationResponse;
  viewKey?: string;
}

export interface DAppSignConfirmationRequest extends WalletMessageBase {
  type: WalletMessageType.DAppSignConfirmationRequest;
  id: string;
  confirmed: boolean;
}

export interface DAppSignConfirmationResponse extends WalletMessageBase {
  type: WalletMessageType.DAppSignConfirmationResponse;
}

export interface DAppDecryptConfirmationRequest extends WalletMessageBase {
  type: WalletMessageType.DAppDecryptConfirmationRequest;
  id: string;
  confirmed: boolean;
}

export interface DAppDecryptConfirmationResponse extends WalletMessageBase {
  type: WalletMessageType.DAppDecryptConfirmationResponse;
}

export interface DAppRecordsConfirmationRequest extends WalletMessageBase {
  type: WalletMessageType.DAppRecordsConfirmationRequest;
  id: string;
  confirmed: boolean;
}

export interface DAppRecordsConfirmationResponse extends WalletMessageBase {
  type: WalletMessageType.DAppRecordsConfirmationResponse;
}

export interface DAppTransactionConfirmationRequest extends WalletMessageBase {
  type: WalletMessageType.DAppTransactionConfirmationRequest;
  id: string;
  confirmed: boolean;
  delegate: boolean;
}

export interface DAppTransactionConfirmationResponse extends WalletMessageBase {
  type: WalletMessageType.DAppTransactionConfirmationResponse;
}

export interface DAppBulkTransactionsConfirmationRequest extends WalletMessageBase {
  type: WalletMessageType.DAppBulkTransactionsConfirmationRequest;
  id: string;
  confirmed: boolean;
  delegate: boolean;
}

export interface DAppBulkTransactionsConfirmationResponse extends WalletMessageBase {
  type: WalletMessageType.DAppBulkTransactionsConfirmationResponse;
}

export interface DAppDeployConfirmationRequest extends WalletMessageBase {
  type: WalletMessageType.DAppDeployConfirmationRequest;
  id: string;
  confirmed: boolean;
  delegate: boolean;
}

export interface DAppDeployConfirmationResponse extends WalletMessageBase {
  type: WalletMessageType.DAppDeployConfirmationResponse;
}

export interface GetAllDAppSessionsRequest extends WalletMessageBase {
  type: WalletMessageType.DAppGetAllSessionsRequest;
}

export interface GetAllDAppSessionsResponse<T> extends WalletMessageBase {
  type: WalletMessageType.DAppGetAllSessionsResponse;
  sessions: T;
}

export interface RemoveDAppSessionRequest extends WalletMessageBase {
  type: WalletMessageType.DAppRemoveSessionRequest;
  origin: string;
}

export interface RemoveDAppSessionResponse<T> extends WalletMessageBase {
  type: WalletMessageType.DAppRemoveSessionResponse;
  sessions: T;
}

export interface DecryptCiphertextsRequest extends WalletMessageBase {
  type: WalletMessageType.DecryptCiphertextsRequest;
  accPublicKey: string;
  ciphertexts: string[];
}

export interface DecryptCiphertextsResponse extends WalletMessageBase {
  type: WalletMessageType.DecryptCiphertextsResponse;
  texts: { ciphertext: string; plaintext: string }[];
}

export interface GetOwnedRecordsRequest extends WalletMessageBase {
  type: WalletMessageType.GetOwnedRecordsRequest;
  accPublicKey: string;
}

export interface GetOwnedRecordsResponse extends WalletMessageBase {
  type: WalletMessageType.GetOwnedRecordsResponse;
}

export interface ImportFromClientRequest extends WalletMessageBase {
  type: WalletMessageType.ImportFromClientRequest;
  password?: string; // Optional for hardware-only wallets (mobile/desktop with Secure Enclave)
  mnemonic: string;
  walletAccounts: WalletAccount[];
  importedAccounts: ImportedAccountBackup[];
}

export interface ImportFromClientResponse extends WalletMessageBase {
  type: WalletMessageType.ImportFromClientResponse;
}

export interface GetAlertsPublicKeyRequest extends WalletMessageBase {
  type: WalletMessageType.GetAlertsPublicKeyRequest;
}

export interface GetAlertsPublicKeyResponse extends WalletMessageBase {
  type: WalletMessageType.GetAlertsPublicKeyResponse;
  publicKey: string | null;
}

export interface SignAlertsLoginRequest extends WalletMessageBase {
  type: WalletMessageType.SignAlertsLoginRequest;
  message: string;
}

export interface SignAlertsLoginResponse extends WalletMessageBase {
  type: WalletMessageType.SignAlertsLoginResponse;
  signatureHex: string | null;
}

export interface GetAlertsE2eePublicKeyRequest extends WalletMessageBase {
  type: WalletMessageType.GetAlertsE2eePublicKeyRequest;
}

export interface GetAlertsE2eePublicKeyResponse extends WalletMessageBase {
  type: WalletMessageType.GetAlertsE2eePublicKeyResponse;
  publicKeyB64Url: string | null;
}

export interface DecryptAlertEnvelopeRequest extends WalletMessageBase {
  type: WalletMessageType.DecryptAlertEnvelopeRequest;
  envelopeB64Url: string;
  context: { profileId: string; deviceId: string; eventId: string };
}

export interface DecryptAlertEnvelopeResponse extends WalletMessageBase {
  type: WalletMessageType.DecryptAlertEnvelopeResponse;
  payload: Record<string, unknown> | null;
}

export enum WalletStatus {
  Idle,
  Locked,
  Ready
}

export interface WalletStorageRecoveryResult {
  verifiedAccounts: number;
  expectedAccounts: number;
  verifiedNotes: number;
  expectedNotes: number;
}

export type WalletRequest =
  | MidenRequest
  | { type: WalletMessageType.RebuildWalletStorageRequest }
  | AcknowledgeRequest
  | GetStateRequest
  | NewWalletRequest
  | NewWalletFromHotKeyRequest
  | UnlockRequest
  | PlatformUnlockRequest
  | PlatformResetRequest
  | LockRequest
  | CreateAccountRequest
  | UpdateCurrentAccountRequest
  | RevealPublicKeyRequest
  | RevealViewKeyRequest
  | RevealPrivateKeyRequest
  | ExportAccountFileRequest
  | RevealHotKeyRequest
  | RemoveSeedPhraseRequest
  | ProvideRecoverySeedRequest
  | GuardianSignatureSchemeStatusRequest
  | SwitchGuardianSignatureSchemeRequest
  | PrepareRecoveryRequest
  | ReleaseRecoveryRequest
  | RevealMnemonicRequest
  | ExportWalletBackupMaterialRequest
  | RemoveAccountRequest
  | EditAccountRequest
  | ImportAccountRequest
  | ImportWatchOnlyAccountRequest
  | ImportMnemonicAccountRequest
  | ConfirmationRequest
  | UpdateSettingsRequest
  | GetSpendingLimitRequest
  | SaveSpendingLimitRequest
  | AssessSpendingLimitRequest
  | GetStrictAuthenticationProtectorsRequest
  | VerifyStrictActionAuthenticationRequest
  | SignTransactionRequest
  | SignWordRequest
  | SignEvmRequest
  | SignRelayRequest
  | GetBorrowLoanAddressRequest
  | SignBorrowLoanRequest
  | PerpsListBurnersRequest
  | PerpsCreateBurnerRequest
  | PerpsRenameBurnerRequest
  | PerpsRestoreBurnersRequest
  | PerpsPreviewBurnerAddressesRequest
  | PerpsEnsureAgentRequest
  | PerpsMarkAgentApprovedRequest
  | PerpsSignL1ActionRequest
  | PerpsSignUserActionRequest
  | PerpsSignBurnerEvmOpRequest
  | PredictionsListBurnersRequest
  | PredictionsCreateBurnerRequest
  | PredictionsRenameBurnerRequest
  | PredictionsRestoreBurnersRequest
  | PredictionsPreviewBurnerAddressesRequest
  | PredictionsEnsureAgentRequest
  | PredictionsMarkAgentApprovedRequest
  | PredictionsSignL1ActionRequest
  | PredictionsSignUserActionRequest
  | PredictionsSignBurnerEvmOpRequest
  | ShieldGetOrCreateBurnerRequest
  | ShieldRotateBurnerRequest
  | ShieldRetireBurnerRequest
  | ShieldListBurnersRequest
  | ShieldUpdateBurnerRequest
  | ShieldDerivePreviewRequest
  | ShieldSignEvmOpRequest
  | ShieldSignPersonalMessageRequest
  | ShieldSignTypedDataRequest
  | ShieldGetTransitRingStatusRequest
  | ShieldEnsureTransitRingRequest
  | ShieldGetActiveTabStateRequest
  | ShieldSetSidePanelOpenRequest
  | ShieldResolveConfirmRequest
  | ShieldGetPendingConfirmRequest
  | ShieldConnectTabRequest
  | ShieldDisconnectTabRequest
  | ShieldSwitchChainRequest
  | ShieldSetModeRequest
  | ShieldSubmitInternalBatchRequest
  | GetClaimPacketSecretRequest
  | StageEphemeralClaimSecretRequest
  | DeleteEphemeralClaimSecretRequest
  | QueueClaimPacketCreateRequest
  | GetClaimPacketSyncHeightRequest
  | PersistNewHotKeyRequest
  | SwapHotKeyRequest
  | ImportHotKeyPairRequest
  | SetGuardianEndpointRequest
  | RevertGuardianEndpointRequest
  | SetGuardianOperatorCommitmentRequest
  | SetGuardianSyncStatusRequest
  | MarkHotKeyRotatedOutRequest
  | RetireRotatedOutHotKeyRequest
  | BackupRefreshRequest
  | BackupDeleteProfileRequest
  | CheckGuardianDriftRequest
  | ApplyUserGuardianEndpointRequest
  | StartGuardianRecoveryRequest
  | GetPublicKeyForCommitmentRequest
  | GetAuthSecretKeyRequest
  | PageRequest
  | DAppGetPayloadRequest
  | DAppPermConfirmationRequest
  | DAppSignConfirmationRequest
  | DAppDecryptConfirmationRequest
  | DAppRecordsConfirmationRequest
  | DAppTransactionConfirmationRequest
  | DAppBulkTransactionsConfirmationRequest
  | DAppDeployConfirmationRequest
  | GetAllDAppSessionsRequest
  | RemoveDAppSessionRequest
  | DecryptCiphertextsRequest
  | GetOwnedRecordsRequest
  | ImportFromClientRequest
  | SyncRequest
  | NoteClaimStarted
  | ProcessTransactionsRequest
  | NoteDeliveryWrittenRequest
  | ReloadEndpointOverridesRequest
  | ImportNoteBytesRequest
  | RetryDeadletteredNotesRequest
  | RetrySwapPaybackVerificationRequest
  | ExportNoteRequest
  | GetInputNoteDetailsRequest
  | ReportTelemetryEventRequest
  | EstimateUsdcxBurnFeeRequest
  | GetAlertsPublicKeyRequest
  | SignAlertsLoginRequest
  | GetAlertsE2eePublicKeyRequest
  | DecryptAlertEnvelopeRequest;

export type WalletResponse =
  | MidenResponse
  | { type: WalletMessageType.RebuildWalletStorageResponse; result: WalletStorageRecoveryResult }
  | AcknowledgeResponse
  | LoadingResponse
  | GetStateResponse
  | NewWalletResponse
  | NewWalletFromHotKeyResponse
  | UnlockResponse
  | PlatformUnlockResponse
  | PlatformResetResponse
  | LockResponse
  | CreateAccountResponse
  | UpdateCurrentAccountResponse
  | RevealPublicKeyResponse
  | RevealViewKeyResponse
  | RevealPrivateKeyResponse
  | ExportAccountFileResponse
  | RevealHotKeyResponse
  | RemoveSeedPhraseResponse
  | ProvideRecoverySeedResponse
  | GuardianSignatureSchemeStatusResponse
  | SwitchGuardianSignatureSchemeResponse
  | PrepareRecoveryResponse
  | ReleaseRecoveryResponse
  | RevealMnemonicResponse
  | ExportWalletBackupMaterialResponse
  | RemoveAccountResponse
  | EditAccountResponse
  | ImportAccountResponse
  | ImportWatchOnlyAccountResponse
  | ImportMnemonicAccountResponse
  | ConfirmationResponse
  | UpdateSettingsResponse
  | GetSpendingLimitResponse
  | SaveSpendingLimitResponse
  | AssessSpendingLimitResponse
  | GetStrictAuthenticationProtectorsResponse
  | VerifyStrictActionAuthenticationResponse
  | SignTransactionResponse
  | SignWordResponse
  | SignEvmResponse
  | SignRelayResponse
  | GetBorrowLoanAddressResponse
  | SignBorrowLoanResponse
  | PerpsListBurnersResponse
  | PerpsCreateBurnerResponse
  | PerpsRenameBurnerResponse
  | PerpsRestoreBurnersResponse
  | PerpsPreviewBurnerAddressesResponse
  | PerpsEnsureAgentResponse
  | PerpsMarkAgentApprovedResponse
  | PerpsSignL1ActionResponse
  | PerpsSignUserActionResponse
  | PerpsSignBurnerEvmOpResponse
  | PredictionsListBurnersResponse
  | PredictionsCreateBurnerResponse
  | PredictionsRenameBurnerResponse
  | PredictionsRestoreBurnersResponse
  | PredictionsPreviewBurnerAddressesResponse
  | PredictionsEnsureAgentResponse
  | PredictionsMarkAgentApprovedResponse
  | PredictionsSignL1ActionResponse
  | PredictionsSignUserActionResponse
  | PredictionsSignBurnerEvmOpResponse
  | ShieldGetOrCreateBurnerResponse
  | ShieldRotateBurnerResponse
  | ShieldRetireBurnerResponse
  | ShieldListBurnersResponse
  | ShieldUpdateBurnerResponse
  | ShieldDerivePreviewResponse
  | ShieldSignEvmOpResponse
  | ShieldSignPersonalMessageResponse
  | ShieldSignTypedDataResponse
  | ShieldGetTransitRingStatusResponse
  | ShieldEnsureTransitRingResponse
  | ShieldGetActiveTabStateResponse
  | ShieldSetSidePanelOpenResponse
  | ShieldResolveConfirmResponse
  | ShieldGetPendingConfirmResponse
  | ShieldConnectTabResponse
  | ShieldDisconnectTabResponse
  | ShieldSwitchChainResponse
  | ShieldSetModeResponse
  | ShieldSubmitInternalBatchResponse
  | GetClaimPacketSecretResponse
  | StageEphemeralClaimSecretResponse
  | DeleteEphemeralClaimSecretResponse
  | QueueClaimPacketCreateResponse
  | GetClaimPacketSyncHeightResponse
  | PersistNewHotKeyResponse
  | SwapHotKeyResponse
  | ImportHotKeyPairResponse
  | SetGuardianEndpointResponse
  | RevertGuardianEndpointResponse
  | SetGuardianOperatorCommitmentResponse
  | SetGuardianSyncStatusResponse
  | MarkHotKeyRotatedOutResponse
  | RetireRotatedOutHotKeyResponse
  | BackupRefreshResponse
  | BackupDeleteProfileResponse
  | CheckGuardianDriftResponse
  | ApplyUserGuardianEndpointResponse
  | StartGuardianRecoveryResponse
  | GetPublicKeyForCommitmentResponse
  | GetAuthSecretKeyResponse
  | PageResponse
  //   | DAppGetPayloadResponse
  | DAppPermConfirmationResponse
  | DAppSignConfirmationResponse
  | DAppDecryptConfirmationResponse
  | DAppRecordsConfirmationResponse
  | DAppTransactionConfirmationResponse
  | DAppBulkTransactionsConfirmationResponse
  | DAppDeployConfirmationResponse
  //   | GetAllDAppSessionsResponse
  // | RemoveDAppSessionResponse
  | DecryptCiphertextsResponse
  | GetOwnedRecordsResponse
  | ImportFromClientResponse
  | SyncResponse
  | NoteClaimStartedResponse
  | ProcessTransactionsResponse
  | NoteDeliveryWrittenResponse
  | ReloadEndpointOverridesResponse
  | ImportNoteBytesResponse
  | RetryDeadletteredNotesResponse
  | RetrySwapPaybackVerificationResponse
  | ExportNoteResponse
  | GetInputNoteDetailsResponse
  | ReportTelemetryEventResponse
  | EstimateUsdcxBurnFeeResponse
  | GetAlertsPublicKeyResponse
  | SignAlertsLoginResponse
  | GetAlertsE2eePublicKeyResponse
  | DecryptAlertEnvelopeResponse;
