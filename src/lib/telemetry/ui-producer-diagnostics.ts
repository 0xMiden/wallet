import type { DAppConfirmationRequest } from 'lib/dapp-browser/confirmation-store';
import type { PerpsErrorCode } from 'lib/perps/errors';
import type { PredictionsErrorCode as RawPredictionsErrorCode } from 'lib/predictions/errors';
import { BURN_FEE_FAILURES, type BurnFeeFailure } from 'lib/usdcx/burn-fee-failure';

import { BRIDGE_SOURCE_ROUTES, type BridgeSourceRoute } from './bridge-receive-failure';
import { classifyError } from './classify';
import { closedDiagnosticPair, ownDiagnosticData, rootDiagnosticStore } from './closed-root-diagnostics';

export const FEATURE_UNAVAILABLE_FEATURES = [
  'earnDeposit',
  'fastBridgeOut',
  'fastBridgeIn',
  'bridgeIn',
  'bridgeOut',
  'usdcxDeposit',
  'usdcxWithdrawal',
  'unknown'
] as const;
export const FEATURE_UNAVAILABLE_REASONS = [
  'off',
  'not-configured',
  'not-deployed',
  'service-down',
  'unknown'
] as const;
export const GUARDIAN_OUTAGE_REASONS = ['consecutive_unreachable', 'request_timeout_fuse'] as const;
export const SUBMISSION_FEEDBACK_BRANCHES = [
  'prover_at_submit',
  'guardian_unanswered',
  'grpc_unknown',
  'no_answer'
] as const;
export const SUBMIT_ENDPOINTS = [
  'submit_proven_transaction',
  'submit_proven_batch',
  'get_transaction_encryption_key',
  'other'
] as const;
export const SUBMIT_GRPC_STATUSES = [
  'unavailable',
  'internal',
  'cancelled',
  'aborted',
  'data_loss',
  'deadline_exceeded',
  'unknown',
  'not_found',
  'invalid_argument',
  'permission_denied',
  'already_exists',
  'resource_exhausted',
  'failed_precondition',
  'out_of_range',
  'unimplemented',
  'unauthenticated',
  'other'
] as const;
export type SubmissionRejectedEndpoint = (typeof SUBMIT_ENDPOINTS)[number];
export type SubmissionRejectedStatus = (typeof SUBMIT_GRPC_STATUSES)[number];
export const PENDING_RETRY_REASONS = [
  'row_missing',
  'not_retryable',
  'guardian_hold',
  'retry_run_active',
  'retry_ack_required',
  'landing_pending',
  'verdict_busy',
  'unsafe_retry',
  'replay_check_failed',
  'replay_request_unreadable',
  'unexpected'
] as const;
export const EARN_POSITIONS_LOAD_STAGES = [
  'configuration',
  'owner_lookup',
  'request',
  'response_decode',
  'position_decode',
  'unrecorded'
] as const;
export const EARN_POSITIONS_LOAD_OUTCOMES = ['complete_failure', 'partial_failure'] as const;
export const EARN_DEPOSIT_SUBMIT_ORIGINS = ['preflight', 'open_position'] as const;
export const SWAP_SUBMIT_FAILURE_ORIGINS = ['review_submit_catch', 'run_swap_catch'] as const;
export const FAUCET_FAILURE_PHASES = [
  'local_request_guard',
  'request_preparation',
  'definitive_refusal',
  'unrecorded'
] as const;
export type FaucetFailurePhase = (typeof FAUCET_FAILURE_PHASES)[number];
export const CONFIRM_APPROVAL_FAILURE_ORIGINS = ['approve', 'decline', 'automatic_reconnect'] as const;
export type ConfirmApprovalFailureOrigin = (typeof CONFIRM_APPROVAL_FAILURE_ORIGINS)[number];
export type EarnPositionsLoadStage = (typeof EARN_POSITIONS_LOAD_STAGES)[number];
export type EarnPositionsLoadOutcome = (typeof EARN_POSITIONS_LOAD_OUTCOMES)[number];
type EarnDepositSubmitOrigin = (typeof EARN_DEPOSIT_SUBMIT_ORIGINS)[number];
type SwapSubmitFailureOrigin = (typeof SWAP_SUBMIT_FAILURE_ORIGINS)[number];
export type BridgeBalanceBranch = 'fast_usdc' | 'circle_usdc' | 'native' | 'registered_erc20' | 'unrecorded';
export type BridgeBalanceStage =
  | 'configuration'
  | 'input_validation'
  | 'request_build'
  | 'request'
  | 'response_decode'
  | 'rpc_rejected'
  | 'value_decode'
  | 'unrecorded';
export const BRIDGE_BALANCE_BRANCHES: readonly BridgeBalanceBranch[] = [
  'fast_usdc',
  'circle_usdc',
  'native',
  'registered_erc20',
  'unrecorded'
];
export const BRIDGE_BALANCE_STAGES: readonly BridgeBalanceStage[] = [
  'configuration',
  'input_validation',
  'request_build',
  'request',
  'response_decode',
  'rpc_rejected',
  'value_decode',
  'unrecorded'
];
export const RETRY_NOTICE_ORIGINS = [
  'history_primary',
  'history_earn_receive',
  'history_payback',
  'status_screen'
] as const;
export const RECIPIENT_VALIDATION_STAGES = ['prefix_rejected', 'decoder_throw', 'validator_exception'] as const;
export const TOKEN_SCALE_PRODUCERS = ['send_amount', 'select_amount'] as const;
export const INVALID_AMOUNT_PRODUCERS = ['send_step', 'command_send'] as const;
export type MainnetAccessCheckFailure =
  | 'endpoint_resolve'
  | 'sdk_ready'
  | 'rpc_client'
  | 'invitation_check'
  | 'unrecorded';
export const MAINNET_ACCESS_CHECK_FAILURES: readonly MainnetAccessCheckFailure[] = [
  'endpoint_resolve',
  'sdk_ready',
  'rpc_client',
  'invitation_check',
  'unrecorded'
];
export const MAINNET_ACCESS_CODE_REJECTION_ORIGINS = ['eligibility_check', 'registration_redemption'] as const;
export type MainnetAccessCodeRejectionOrigin = (typeof MAINNET_ACCESS_CODE_REJECTION_ORIGINS)[number];
export type NoteClaimFailureOrigin = 'queue_single' | 'queue_batch' | 'transaction_row';
export const NOTE_CLAIM_FAILURE_ORIGINS: readonly NoteClaimFailureOrigin[] = [
  'queue_single',
  'queue_batch',
  'transaction_row'
];
export type UiFailureKind =
  | 'network'
  | 'rpc'
  | 'proving'
  | 'validation'
  | 'storage'
  | 'access_denied'
  | 'timeout'
  | 'unknown'
  | 'unavailable';
export const UI_FAILURE_KINDS: readonly UiFailureKind[] = [
  'network',
  'rpc',
  'proving',
  'validation',
  'storage',
  'access_denied',
  'timeout',
  'unknown',
  'unavailable'
];

export function classifyUiFailure(error: unknown): UiFailureKind {
  try {
    const kind = classifyError(error);
    return kind === 'auth' ? 'access_denied' : kind;
  } catch {
    return 'unavailable';
  }
}

export const BACKUP_NETWORK_FAILURE_STAGES = ['declared_network', 'genesis_header'] as const;
export type BackupNetworkFailureStage = (typeof BACKUP_NETWORK_FAILURE_STAGES)[number];
export const BACKUP_EXPORT_FAILURE_STAGES = ['snapshot', 'file_preparation', 'browser_handoff'] as const;
export type BackupExportFailureStage = (typeof BACKUP_EXPORT_FAILURE_STAGES)[number];
export const PERPS_ORDER_SUBMIT_ORIGINS = [
  'partial_errors',
  'ensure_agent_approved',
  'update_leverage',
  'prepare_order',
  'approve_builder_fee',
  'place_order'
] as const;
export type PerpsOrderSubmitOrigin = (typeof PERPS_ORDER_SUBMIT_ORIGINS)[number];
export const PERPS_ORDER_ERROR_CODES = [
  'insufficient_margin',
  'would_match',
  'invalid_tick',
  'min_notional',
  'agent_unapproved',
  'oracle_band',
  'close_only',
  'stale_price',
  'nonce_rejected',
  'rate_limited',
  'network',
  'user_rejected',
  'unknown'
] as const;
export type PerpsOrderErrorCode = (typeof PERPS_ORDER_ERROR_CODES)[number];
const PERPS_ERROR_CODE_MAP: Readonly<Record<PerpsErrorCode, PerpsOrderErrorCode>> = {
  INSUFFICIENT_MARGIN: 'insufficient_margin',
  WOULD_MATCH: 'would_match',
  INVALID_TICK: 'invalid_tick',
  MIN_NOTIONAL: 'min_notional',
  AGENT_UNAPPROVED: 'agent_unapproved',
  ORACLE_BAND: 'oracle_band',
  CLOSE_ONLY: 'close_only',
  STALE_PRICE: 'stale_price',
  NONCE_REJECTED: 'nonce_rejected',
  RATE_LIMITED: 'rate_limited',
  NETWORK: 'network',
  USER_REJECTED: 'user_rejected',
  UNKNOWN: 'unknown'
};
export function toPerpsOrderErrorCode(code: unknown): PerpsOrderErrorCode {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(PERPS_ERROR_CODE_MAP, code)
    ? PERPS_ERROR_CODE_MAP[code as PerpsErrorCode]
    : 'unknown';
}
export type FeatureUnavailableFeature = (typeof FEATURE_UNAVAILABLE_FEATURES)[number];
export type FeatureUnavailableReason = (typeof FEATURE_UNAVAILABLE_REASONS)[number];
export type SubmissionFeedbackBranch = (typeof SUBMISSION_FEEDBACK_BRANCHES)[number];
export type PendingRetryReason = (typeof PENDING_RETRY_REASONS)[number];
export type RetryNoticeOrigin = (typeof RETRY_NOTICE_ORIGINS)[number];
export type RecipientValidationStage = (typeof RECIPIENT_VALIDATION_STAGES)[number];
type TokenScaleProducer = (typeof TOKEN_SCALE_PRODUCERS)[number];
type InvalidAmountProducer = (typeof INVALID_AMOUNT_PRODUCERS)[number];
export type GuardianOutageReason = (typeof GUARDIAN_OUTAGE_REASONS)[number];
const ONE_CLICK_QUOTE_FAILURES = ['no_liquidity', 'invalid_recipient', 'http_refused', 'upstream', 'other'] as const;
export type OneClickQuoteFailure = (typeof ONE_CLICK_QUOTE_FAILURES)[number];

export const BRIDGE_DEPOSIT_NOTICE_STEPS = ['amount', 'address'] as const;
export type BridgeDepositNoticeStep = (typeof BRIDGE_DEPOSIT_NOTICE_STEPS)[number];
export const BRIDGE_DEPOSIT_NOTICE_ROUTES = ['agglayer', 'epoch', 'usdcx'] as const;
export type BridgeDepositNoticeRoute = (typeof BRIDGE_DEPOSIT_NOTICE_ROUTES)[number];
export const BRIDGE_DEPOSIT_NOTICE_REASONS = [
  'amount_below_fee',
  'relayer_unfunded',
  'config_mismatch',
  'reserve_unavailable',
  'epoch_quote_failed',
  'chain_not_served',
  'arrival_funds_short',
  'arrival_pricing_failed',
  'terms_missing_reserve',
  'terms_epoch_changed',
  'terms_circle_changed',
  'epoch_requote_unavailable',
  'epoch_requote_failed'
] as const;
export type BridgeDepositNoticeReason = (typeof BRIDGE_DEPOSIT_NOTICE_REASONS)[number];
export const BRIDGE_DEPOSIT_RESERVE_CAUSES = [
  'relay_chain_missing',
  'evm_chain_missing',
  'epoch_asset_unresolved',
  'agglayer_registry_not_ok',
  'agglayer_network_id_not_ok',
  'agglayer_registry_miss',
  'faucet_unlisted',
  'price_missing',
  'limit_zero',
  'limit_threw',
  'estimate_no_price',
  'unknown'
] as const;
export type BridgeDepositReserveCause = (typeof BRIDGE_DEPOSIT_RESERVE_CAUSES)[number];
export const DEADLETTER_NOTE_REASONS = ['transport', 'malformed', 'rejected', 'unavailable', 'mixed'] as const;
export type DeadletterNoteReason = (typeof DEADLETTER_NOTE_REASONS)[number];

export const MIDEN_NAME_REGISTRATION_PRODUCERS = ['claim', 'status'] as const;
export type MidenNameRegistrationProducer = (typeof MIDEN_NAME_REGISTRATION_PRODUCERS)[number];
export const MIDEN_NAME_REGISTRATION_CLAIM_FAILURES = [
  'taken',
  'price_changed',
  'script_not_allowed',
  'registry_mismatch',
  'funding_unavailable',
  'short_payment',
  'short_native',
  'unexpected'
] as const;
export type MidenNameRegistrationClaimFailure = (typeof MIDEN_NAME_REGISTRATION_CLAIM_FAILURES)[number];
export const MIDEN_NAME_REGISTRATION_STATUS_FAILURES = [
  'taken',
  'expired',
  'discarded',
  'claim_failed',
  'tx_failed'
] as const;
export type MidenNameRegistrationStatusFailure = (typeof MIDEN_NAME_REGISTRATION_STATUS_FAILURES)[number];
export const MIDEN_NAME_REGISTRATION_FAILURES = Object.freeze(
  Array.from(
    new Set<MidenNameRegistrationClaimFailure | MidenNameRegistrationStatusFailure>([
      ...MIDEN_NAME_REGISTRATION_CLAIM_FAILURES,
      ...MIDEN_NAME_REGISTRATION_STATUS_FAILURES
    ])
  )
);
export type MidenNameRegistrationFailure = (typeof MIDEN_NAME_REGISTRATION_FAILURES)[number];

export const PREDICTIONS_WITHDRAW_PRODUCERS = [
  'below_min',
  'exceeds_available',
  'execute_withdraw',
  'execute_withdraw_sheet',
  'sweep_perp_to_spot'
] as const;
export type PredictionsWithdrawProducer = (typeof PREDICTIONS_WITHDRAW_PRODUCERS)[number];
export const PREDICTIONS_ERROR_CODES = [
  'validation',
  'insufficient_balance',
  'min_notional',
  'close_only',
  'stale_price',
  'agent_unapproved',
  'rate_limited',
  'network',
  'user_rejected',
  'withdraw_failed',
  'cancel_failed',
  'unknown'
] as const;
export type PredictionsErrorCode = (typeof PREDICTIONS_ERROR_CODES)[number];
const PREDICTIONS_ERROR_CODE_MAP: Readonly<Record<RawPredictionsErrorCode, PredictionsErrorCode>> = {
  VALIDATION: 'validation',
  INSUFFICIENT_BALANCE: 'insufficient_balance',
  MIN_NOTIONAL: 'min_notional',
  CLOSE_ONLY: 'close_only',
  STALE_PRICE: 'stale_price',
  AGENT_UNAPPROVED: 'agent_unapproved',
  RATE_LIMITED: 'rate_limited',
  NETWORK: 'network',
  USER_REJECTED: 'user_rejected',
  WITHDRAW_FAILED: 'withdraw_failed',
  CANCEL_FAILED: 'cancel_failed',
  UNKNOWN: 'unknown'
};
export function toPredictionsErrorCode(code: unknown): PredictionsErrorCode {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(PREDICTIONS_ERROR_CODE_MAP, code)
    ? PREDICTIONS_ERROR_CODE_MAP[code as RawPredictionsErrorCode]
    : 'unknown';
}

export const PERPS_FUNDING_QUOTE_PRODUCERS = ['deposit', 'deposit_rescue', 'withdraw', 'quick_fund_drawer'] as const;
export type PerpsFundingQuoteProducer = (typeof PERPS_FUNDING_QUOTE_PRODUCERS)[number];
export const PERPS_FUNDING_QUOTE_FAILURES = [
  'rescue_unavailable',
  'missing_params',
  'config_unavailable',
  'below_minimum',
  'burn_fee_unavailable',
  'network',
  'rpc',
  'proving',
  'validation',
  'storage',
  'access_denied',
  'timeout',
  'unknown',
  'unavailable'
] as const;
export type PerpsFundingQuoteFailure = (typeof PERPS_FUNDING_QUOTE_FAILURES)[number];
export function classifyPerpsFundingQuoteFailure(error: unknown): PerpsFundingQuoteFailure {
  try {
    if (error instanceof RangeError) {
      const msg = error.message.toLowerCase();
      return msg.includes('minimum') || msg.includes('activation reserve') ? 'below_minimum' : 'validation';
    }
    if (error instanceof Error) {
      const msg = error.message.toLowerCase();
      if (
        msg.includes('missing deposit quote parameters') ||
        msg.includes('missing withdraw quote parameters') ||
        msg.includes('missing funding adapter')
      ) {
        return 'missing_params';
      }
      if (msg.includes('burn fee')) return 'burn_fee_unavailable';
      if (
        msg.includes('funding is unavailable') ||
        msg.includes('unconfigured') ||
        msg.includes('executor config') ||
        msg.includes('requires hyperliquid usdc2') ||
        msg.includes('missing miden or hypercore usdc pair')
      ) {
        return 'config_unavailable';
      }
    }
    return classifyUiFailure(error);
  } catch {
    return 'unavailable';
  }
}

export const BRIDGE_DEPOSIT_SUBMIT_PRODUCERS = [
  'handle_confirm_catch',
  'relay_start_catch',
  'relay_start_fallback'
] as const;
export type BridgeDepositSubmitProducer = (typeof BRIDGE_DEPOSIT_SUBMIT_PRODUCERS)[number];

export const DAPP_APPROVAL_REQUEST_TYPES = [
  'connect',
  'sign',
  'login_sign',
  'guardian_request',
  'multisig_proposal_approval',
  'transaction',
  'consume',
  'import_private_note',
  'private_data'
] as const;
export type DappApprovalRequestType = (typeof DAPP_APPROVAL_REQUEST_TYPES)[number];
export const RED_PACKET_COPY_METHODS = ['copy', 'copy_fallback', 'unavailable'] as const;
export type RedPacketCopyMethod = (typeof RED_PACKET_COPY_METHODS)[number];
export const RED_PACKET_COPY_FAILURE_REASONS = [
  'clipboard_api_unavailable',
  'not_allowed',
  'security_error',
  'invalid_state',
  'type_error',
  'native_failed',
  'other',
  'unavailable'
] as const;
export type RedPacketCopyFailureReason = (typeof RED_PACKET_COPY_FAILURE_REASONS)[number];
export const RED_PACKET_DOCUMENT_FOCUSED = ['yes', 'no', 'unavailable'] as const;
export type RedPacketDocumentFocused = (typeof RED_PACKET_DOCUMENT_FOCUSED)[number];
export function classifyRedPacketCopyFailureReason(error: unknown): RedPacketCopyFailureReason {
  try {
    if (typeof error !== 'object' || error === null) return 'other';
    const name: unknown = Reflect.get(error, 'name');
    switch (name) {
      case 'NotAllowedError':
        return 'not_allowed';
      case 'SecurityError':
        return 'security_error';
      case 'InvalidStateError':
        return 'invalid_state';
      case 'TypeError':
        return 'type_error';
      default:
        return 'other';
    }
  } catch {
    return 'other';
  }
}
const DAPP_APPROVAL_REQUEST_TYPE_MAP: Readonly<Record<DAppConfirmationRequest['type'], DappApprovalRequestType>> = {
  connect: 'connect',
  sign: 'sign',
  loginSign: 'login_sign',
  guardianAuth: 'guardian_request',
  multisigProposalApproval: 'multisig_proposal_approval',
  transaction: 'transaction',
  consume: 'consume',
  importPrivateNote: 'import_private_note',
  privateData: 'private_data'
};
export function toDappApprovalRequestType(type: unknown): DappApprovalRequestType | undefined {
  return typeof type === 'string' && Object.prototype.hasOwnProperty.call(DAPP_APPROVAL_REQUEST_TYPE_MAP, type)
    ? DAPP_APPROVAL_REQUEST_TYPE_MAP[type as DAppConfirmationRequest['type']]
    : undefined;
}

export type UiEvidenceInput =
  | { kind: 'guardian_outage'; guardianOutageReason: GuardianOutageReason }
  | { kind: 'earn_deposit_submit'; earnDepositSubmitOrigin: EarnDepositSubmitOrigin }
  | { kind: 'swap_submit_failure'; swapSubmitFailureOrigin: SwapSubmitFailureOrigin }
  | { kind: 'faucet_failure'; faucetFailurePhase: FaucetFailurePhase }
  | { kind: 'confirm_approval_failure'; confirmApprovalFailureOrigin: ConfirmApprovalFailureOrigin }
  | {
      kind: 'bridge_balance_read';
      bridgeBalanceBranch: BridgeBalanceBranch;
      bridgeBalanceStage: BridgeBalanceStage;
    }
  | {
      kind: 'feature_unavailable';
      featureUnavailableFeature: FeatureUnavailableFeature;
      featureUnavailableReason: FeatureUnavailableReason;
    }
  | { kind: 'submission_feedback'; submissionFeedbackBranch: SubmissionFeedbackBranch }
  | {
      kind: 'submission_rejected';
      submissionRejectedEndpoint: SubmissionRejectedEndpoint;
      submissionRejectedStatus: SubmissionRejectedStatus;
    }
  | { kind: 'pending_retry'; pendingRetryReason: PendingRetryReason }
  | {
      kind: 'history_retry';
      retryNoticeOrigin: 'history_primary' | 'history_earn_receive';
      pendingRetryReason: PendingRetryReason;
    }
  | { kind: 'history_payback_retry'; retryNoticeOrigin: 'history_payback'; pendingRetryReason: PendingRetryReason }
  | { kind: 'transaction_retry'; retryNoticeOrigin: 'status_screen'; pendingRetryReason: PendingRetryReason }
  | { kind: 'recipient_validation'; recipientValidationStage: RecipientValidationStage }
  | { kind: 'token_scale'; tokenScaleProducer: TokenScaleProducer }
  | { kind: 'invalid_amount'; invalidAmountProducer: InvalidAmountProducer }
  | {
      kind: 'earn_positions_load';
      earnPositionsLoadStage: EarnPositionsLoadStage;
      earnPositionsLoadOutcome: EarnPositionsLoadOutcome;
    }
  | { kind: 'burn_fee'; burnFeeFailure: BurnFeeFailure }
  | { kind: 'one_click_quote'; oneClickQuoteFailure: OneClickQuoteFailure }
  | { kind: 'mainnet_access_check'; mainnetAccessCheckFailure: MainnetAccessCheckFailure; uiFailureKind: UiFailureKind }
  | {
      kind: 'mainnet_access_code_rejection';
      mainnetAccessCodeRejectionOrigin: MainnetAccessCodeRejectionOrigin;
    }
  | { kind: 'note_claim'; noteClaimFailureOrigin: NoteClaimFailureOrigin; uiFailureKind: UiFailureKind }
  | { kind: 'backup_network_failure'; backupNetworkFailureStage: BackupNetworkFailureStage }
  | { kind: 'backup_export_failure'; backupExportFailureStage: BackupExportFailureStage }
  | {
      kind: 'perps_order_submit';
      perpsOrderSubmitOrigin: PerpsOrderSubmitOrigin;
      perpsOrderErrorCode: PerpsOrderErrorCode;
    }
  | {
      kind: 'bridge_deposit_notice';
      bridgeDepositNoticeStep: BridgeDepositNoticeStep;
      bridgeDepositNoticeRoute: BridgeDepositNoticeRoute;
      bridgeDepositNoticeReason: BridgeDepositNoticeReason;
    }
  | {
      kind: 'bridge_deposit_reserve_unavailable';
      bridgeDepositNoticeStep: 'amount';
      bridgeDepositNoticeRoute: BridgeDepositNoticeRoute;
      bridgeDepositNoticeReason: 'reserve_unavailable';
      bridgeDepositReserveCause: BridgeDepositReserveCause;
    }
  | { kind: 'deadletter_notes'; deadletterNoteReason: DeadletterNoteReason }
  | {
      kind: 'miden_name_registration_claim';
      midenNameRegistrationProducer: 'claim';
      midenNameRegistrationFailure: MidenNameRegistrationClaimFailure;
    }
  | {
      kind: 'miden_name_registration_status';
      midenNameRegistrationProducer: 'status';
      midenNameRegistrationFailure: MidenNameRegistrationStatusFailure;
    }
  | {
      kind: 'predictions_withdraw';
      predictionsWithdrawProducer: PredictionsWithdrawProducer;
      predictionsErrorCode: PredictionsErrorCode;
    }
  | {
      kind: 'perps_funding_quote';
      perpsFundingQuoteProducer: PerpsFundingQuoteProducer;
      perpsFundingQuoteFailure: PerpsFundingQuoteFailure;
    }
  | {
      kind: 'bridge_deposit_submit';
      bridgeDepositSubmitProducer: BridgeDepositSubmitProducer;
      bridgeSourceRoute: BridgeSourceRoute;
      uiFailureKind: UiFailureKind;
    }
  | {
      kind: 'dapp_approval_failure';
      dappApprovalRequestType: DappApprovalRequestType;
      uiFailureKind: UiFailureKind;
    }
  | {
      kind: 'red_packet_copy_failed';
      copyMethod: RedPacketCopyMethod;
      copyFailureReason: RedPacketCopyFailureReason;
      documentFocused: RedPacketDocumentFocused;
    };
export type UiProducerDiagnostics = {
  confirmApprovalFailureOrigin?: ConfirmApprovalFailureOrigin;
  guardianOutageReason?: GuardianOutageReason;
  earnPositionsLoadStage?: EarnPositionsLoadStage;
  earnPositionsLoadOutcome?: EarnPositionsLoadOutcome;
  earnDepositSubmitOrigin?: EarnDepositSubmitOrigin;
  swapSubmitFailureOrigin?: SwapSubmitFailureOrigin;
  faucetFailurePhase?: FaucetFailurePhase;
  bridgeBalanceBranch?: BridgeBalanceBranch;
  bridgeBalanceStage?: BridgeBalanceStage;
  featureUnavailableFeature?: FeatureUnavailableFeature;
  featureUnavailableReason?: FeatureUnavailableReason;
  submissionFeedbackBranch?: SubmissionFeedbackBranch;
  submissionRejectedEndpoint?: SubmissionRejectedEndpoint;
  submissionRejectedStatus?: SubmissionRejectedStatus;
  pendingRetryReason?: PendingRetryReason;
  retryNoticeOrigin?: RetryNoticeOrigin;
  recipientValidationStage?: RecipientValidationStage;
  tokenScaleProducer?: TokenScaleProducer;
  invalidAmountProducer?: InvalidAmountProducer;
  burnFeeFailure?: BurnFeeFailure;
  oneClickQuoteFailure?: OneClickQuoteFailure;
  mainnetAccessCheckFailure?: MainnetAccessCheckFailure;
  mainnetAccessCodeRejectionOrigin?: MainnetAccessCodeRejectionOrigin;
  noteClaimFailureOrigin?: NoteClaimFailureOrigin;
  uiFailureKind?: UiFailureKind;
  backupNetworkFailureStage?: BackupNetworkFailureStage;
  backupExportFailureStage?: BackupExportFailureStage;
  perpsOrderSubmitOrigin?: PerpsOrderSubmitOrigin;
  perpsOrderErrorCode?: PerpsOrderErrorCode;
  bridgeDepositNoticeStep?: BridgeDepositNoticeStep;
  bridgeDepositNoticeRoute?: BridgeDepositNoticeRoute;
  bridgeDepositNoticeReason?: BridgeDepositNoticeReason;
  bridgeDepositReserveCause?: BridgeDepositReserveCause;
  deadletterNoteReason?: DeadletterNoteReason;
  midenNameRegistrationProducer?: MidenNameRegistrationProducer;
  midenNameRegistrationFailure?: MidenNameRegistrationFailure;
  predictionsWithdrawProducer?: PredictionsWithdrawProducer;
  predictionsErrorCode?: PredictionsErrorCode;
  perpsFundingQuoteProducer?: PerpsFundingQuoteProducer;
  perpsFundingQuoteFailure?: PerpsFundingQuoteFailure;
  bridgeDepositSubmitProducer?: BridgeDepositSubmitProducer;
  bridgeSourceRoute?: BridgeSourceRoute;
  dappApprovalRequestType?: DappApprovalRequestType;
  copyMethod?: RedPacketCopyMethod;
  copyFailureReason?: RedPacketCopyFailureReason;
  documentFocused?: RedPacketDocumentFocused;
};
export const UI_PRODUCER_KEYS = [
  'confirmApprovalFailureOrigin',
  'guardianOutageReason',
  'earnPositionsLoadStage',
  'earnPositionsLoadOutcome',
  'earnDepositSubmitOrigin',
  'swapSubmitFailureOrigin',
  'faucetFailurePhase',
  'bridgeBalanceBranch',
  'bridgeBalanceStage',
  'featureUnavailableFeature',
  'featureUnavailableReason',
  'submissionFeedbackBranch',
  'submissionRejectedEndpoint',
  'submissionRejectedStatus',
  'pendingRetryReason',
  'retryNoticeOrigin',
  'recipientValidationStage',
  'tokenScaleProducer',
  'invalidAmountProducer',
  'burnFeeFailure',
  'oneClickQuoteFailure',
  'mainnetAccessCheckFailure',
  'mainnetAccessCodeRejectionOrigin',
  'noteClaimFailureOrigin',
  'uiFailureKind',
  'backupNetworkFailureStage',
  'backupExportFailureStage',
  'perpsOrderSubmitOrigin',
  'perpsOrderErrorCode',
  'bridgeDepositNoticeStep',
  'bridgeDepositNoticeRoute',
  'bridgeDepositNoticeReason',
  'bridgeDepositReserveCause',
  'deadletterNoteReason',
  'midenNameRegistrationProducer',
  'midenNameRegistrationFailure',
  'predictionsWithdrawProducer',
  'predictionsErrorCode',
  'perpsFundingQuoteProducer',
  'perpsFundingQuoteFailure',
  'bridgeDepositSubmitProducer',
  'bridgeSourceRoute',
  'dappApprovalRequestType',
  'copyMethod',
  'copyFailureReason',
  'documentFocused'
] as const;
const groups = {
  confirm_approval_failure: {
    id: 'raw_confirm_approval_failed',
    surface: 'notice',
    fields: { confirmApprovalFailureOrigin: CONFIRM_APPROVAL_FAILURE_ORIGINS }
  },
  guardian_outage: {
    id: 'connectivityGuardianBody',
    surface: 'inline',
    fields: { guardianOutageReason: GUARDIAN_OUTAGE_REASONS }
  },
  earn_deposit_submit: {
    id: 'raw_earn_deposit_submit_failed',
    surface: 'notice',
    fields: { earnDepositSubmitOrigin: EARN_DEPOSIT_SUBMIT_ORIGINS }
  },
  swap_submit_failure: {
    id: 'raw_swap_submit_failed',
    surface: 'review',
    fields: { swapSubmitFailureOrigin: SWAP_SUBMIT_FAILURE_ORIGINS }
  },
  faucet_failure: {
    id: 'raw_home_faucet_failed',
    surface: 'prompt',
    fields: { faucetFailurePhase: FAUCET_FAILURE_PHASES }
  },
  earn_positions_load: {
    id: 'earnPositionsLoadError',
    surface: 'notice',
    fields: {
      earnPositionsLoadStage: EARN_POSITIONS_LOAD_STAGES,
      earnPositionsLoadOutcome: EARN_POSITIONS_LOAD_OUTCOMES
    }
  },
  bridge_balance_read: {
    id: 'raw_bridge_balance_failed',
    surface: 'field',
    fields: { bridgeBalanceBranch: BRIDGE_BALANCE_BRANCHES, bridgeBalanceStage: BRIDGE_BALANCE_STAGES }
  },
  feature_unavailable: {
    id: 'bridgeFeatureUnavailableBody',
    surface: 'notice',
    fields: {
      featureUnavailableFeature: FEATURE_UNAVAILABLE_FEATURES,
      featureUnavailableReason: FEATURE_UNAVAILABLE_REASONS
    }
  },
  submission_feedback: {
    id: 'submissionUnanswered',
    surface: 'status_screen',
    fields: { submissionFeedbackBranch: SUBMISSION_FEEDBACK_BRANCHES }
  },
  submission_rejected: {
    id: 'submissionRejectedByNetwork',
    surface: 'notice',
    fields: { submissionRejectedEndpoint: SUBMIT_ENDPOINTS, submissionRejectedStatus: SUBMIT_GRPC_STATUSES }
  },
  pending_retry: {
    id: 'raw_pending_activity_retry_failed',
    surface: 'notice',
    fields: { pendingRetryReason: PENDING_RETRY_REASONS }
  },
  mainnet_access_check: {
    id: 'mainnetAccessCheckFailed',
    surface: 'inline',
    fields: { mainnetAccessCheckFailure: MAINNET_ACCESS_CHECK_FAILURES, uiFailureKind: UI_FAILURE_KINDS }
  },
  mainnet_access_code_rejection: {
    id: 'mainnetAccessCodeRejected',
    surface: 'inline',
    fields: { mainnetAccessCodeRejectionOrigin: MAINNET_ACCESS_CODE_REJECTION_ORIGINS }
  },
  note_claim: {
    id: 'noteClaimFailedRetry',
    surface: 'notice',
    fields: { noteClaimFailureOrigin: NOTE_CLAIM_FAILURE_ORIGINS, uiFailureKind: UI_FAILURE_KINDS }
  },
  burn_fee: {
    id: 'usdcxBurnFeeUnavailable',
    surface: 'field',
    fields: { burnFeeFailure: BURN_FEE_FAILURES }
  },
  one_click_quote: {
    id: 'oneClickQuoteUnavailable',
    surface: ['inline', 'notice'],
    fields: { oneClickQuoteFailure: ONE_CLICK_QUOTE_FAILURES }
  },
  history_retry: {
    id: 'raw_history_retry_failed',
    surface: 'inline',
    fields: {
      retryNoticeOrigin: ['history_primary', 'history_earn_receive'],
      pendingRetryReason: PENDING_RETRY_REASONS
    }
  },
  history_payback_retry: {
    id: 'raw_history_retry_failed',
    surface: 'notice',
    fields: { retryNoticeOrigin: ['history_payback'], pendingRetryReason: PENDING_RETRY_REASONS }
  },
  transaction_retry: {
    id: 'raw_transaction_retry_failed',
    surface: 'inline',
    fields: { retryNoticeOrigin: ['status_screen'], pendingRetryReason: PENDING_RETRY_REASONS }
  },
  backup_network_failure: {
    id: 'encryptedWalletFileWrongNetwork',
    surface: 'field',
    fields: { backupNetworkFailureStage: BACKUP_NETWORK_FAILURE_STAGES }
  },
  backup_export_failure: {
    id: 'encryptedWalletFileExportFailedDesc',
    surface: 'inline',
    fields: { backupExportFailureStage: BACKUP_EXPORT_FAILURE_STAGES }
  },
  recipient_validation: {
    id: 'invalidMidenAccountId',
    surface: 'inline',
    fields: { recipientValidationStage: RECIPIENT_VALIDATION_STAGES }
  },
  token_scale: {
    id: 'unknownTokenScale',
    surface: 'inline',
    fields: { tokenScaleProducer: TOKEN_SCALE_PRODUCERS }
  },
  invalid_amount: {
    id: 'invalidAmount',
    surface: 'field',
    fields: { invalidAmountProducer: INVALID_AMOUNT_PRODUCERS }
  },
  perps_order_submit: {
    id: 'perpsOrderSubmitFailed',
    surface: 'inline',
    fields: {
      perpsOrderSubmitOrigin: PERPS_ORDER_SUBMIT_ORIGINS,
      perpsOrderErrorCode: PERPS_ORDER_ERROR_CODES
    }
  },
  bridge_deposit_notice: {
    id: 'raw_bridge_deposit_failed',
    surface: 'notice',
    fields: {
      bridgeDepositNoticeStep: BRIDGE_DEPOSIT_NOTICE_STEPS,
      bridgeDepositNoticeRoute: BRIDGE_DEPOSIT_NOTICE_ROUTES,
      bridgeDepositNoticeReason: BRIDGE_DEPOSIT_NOTICE_REASONS
    }
  },
  bridge_deposit_reserve_unavailable: {
    id: 'raw_bridge_deposit_failed',
    surface: 'notice',
    fields: {
      bridgeDepositNoticeStep: ['amount'],
      bridgeDepositNoticeRoute: BRIDGE_DEPOSIT_NOTICE_ROUTES,
      bridgeDepositNoticeReason: ['reserve_unavailable'],
      bridgeDepositReserveCause: BRIDGE_DEPOSIT_RESERVE_CAUSES
    }
  },
  deadletter_notes: {
    id: ['deadletteredNotesBodyOne', 'deadletteredNotesBody'],
    surface: 'inline',
    fields: { deadletterNoteReason: DEADLETTER_NOTE_REASONS }
  },
  miden_name_registration_claim: {
    id: 'raw_miden_name_registration_failed',
    surface: 'inline',
    fields: {
      midenNameRegistrationProducer: ['claim'],
      midenNameRegistrationFailure: MIDEN_NAME_REGISTRATION_CLAIM_FAILURES
    }
  },
  miden_name_registration_status: {
    id: 'raw_miden_name_registration_failed',
    surface: 'notice',
    fields: {
      midenNameRegistrationProducer: ['status'],
      midenNameRegistrationFailure: MIDEN_NAME_REGISTRATION_STATUS_FAILURES
    }
  },
  predictions_withdraw: {
    id: 'predictionsWithdrawFailed',
    surface: ['inline', 'passcode'],
    fields: {
      predictionsWithdrawProducer: PREDICTIONS_WITHDRAW_PRODUCERS,
      predictionsErrorCode: PREDICTIONS_ERROR_CODES
    }
  },
  perps_funding_quote: {
    id: 'perpsFundingQuoteFailed',
    surface: 'inline',
    fields: {
      perpsFundingQuoteProducer: PERPS_FUNDING_QUOTE_PRODUCERS,
      perpsFundingQuoteFailure: PERPS_FUNDING_QUOTE_FAILURES
    }
  },
  bridge_deposit_submit: {
    id: 'raw_bridge_deposit_submit_failed',
    surface: ['review', 'notice'],
    fields: {
      bridgeDepositSubmitProducer: BRIDGE_DEPOSIT_SUBMIT_PRODUCERS,
      bridgeSourceRoute: BRIDGE_SOURCE_ROUTES,
      uiFailureKind: UI_FAILURE_KINDS
    }
  },
  dapp_approval_failure: {
    id: 'raw_dapp_approval_failed',
    surface: ['notice', 'inline'],
    fields: {
      dappApprovalRequestType: DAPP_APPROVAL_REQUEST_TYPES,
      uiFailureKind: UI_FAILURE_KINDS
    }
  },
  red_packet_copy_failed: {
    id: 'redPacketsCopyFailed',
    surface: 'notice',
    fields: {
      copyMethod: RED_PACKET_COPY_METHODS,
      copyFailureReason: RED_PACKET_COPY_FAILURE_REASONS,
      documentFocused: RED_PACKET_DOCUMENT_FOCUSED
    }
  }
} as const;
export function validateUiEvidence(id: unknown, surface: unknown, value: unknown): UiEvidenceInput | undefined {
  try {
    const kind = ownDiagnosticData(value, 'kind');
    if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(groups, kind)) return undefined;
    const group = groups[kind as keyof typeof groups];
    const idAllowed = typeof group.id === 'string' ? id === group.id : group.id.some(item => item === id);
    const surfaceAllowed =
      typeof group.surface === 'string' ? surface === group.surface : group.surface.some(item => item === surface);
    if (!idAllowed || !surfaceAllowed) return undefined;
    return closedDiagnosticPair<UiEvidenceInput>(value, { kind: [kind], ...group.fields });
  } catch {
    return undefined;
  }
}
const reports = new WeakMap<object, { id: unknown; surface: unknown; value: UiEvidenceInput }>();
export function annotateUiProducer(error: unknown, id: unknown, surface: unknown, value: unknown): void {
  try {
    if (typeof error !== 'object' || error === null) return;
    const safe = validateUiEvidence(id, surface, value);
    if (safe) reports.set(error, { id, surface, value: safe });
    else reports.delete(error);
  } catch {
    /* Diagnostics cannot change the display. */
  }
}
export function snapshotUiProducer(error: unknown, id: unknown, surface: unknown): UiProducerDiagnostics | undefined {
  try {
    if (typeof error !== 'object' || error === null) return undefined;
    const stored = reports.get(error);
    if (!stored || stored.id !== id || stored.surface !== surface) return undefined;
    const value = validateUiEvidence(id, surface, stored.value);
    if (!value) return undefined;
    const { kind: _kind, ...fields } = value;
    return fields;
  } catch {
    return undefined;
  }
}
function closedErrorObservation<T extends string>(values: readonly T[]) {
  const observations = new WeakMap<object, T>();
  return {
    annotate(error: unknown, value: unknown): void {
      try {
        if (typeof error !== 'object' || error === null) return;
        const safe = values.find(item => item === value);
        if (safe === undefined) observations.delete(error);
        else observations.set(error, safe);
      } catch {
        /* Preserve the original rejection. */
      }
    },
    snapshot(error: unknown): T | undefined {
      try {
        return typeof error === 'object' && error !== null ? observations.get(error) : undefined;
      } catch {
        return undefined;
      }
    }
  };
}
const retries = closedErrorObservation(PENDING_RETRY_REASONS);
export const annotatePendingRetry = retries.annotate;
export const snapshotPendingRetry = retries.snapshot;
const recipients = closedErrorObservation(RECIPIENT_VALIDATION_STAGES);
export const annotateRecipientValidation = recipients.annotate;
export const snapshotRecipientValidation = recipients.snapshot;

const mainnetChecks = closedErrorObservation(MAINNET_ACCESS_CHECK_FAILURES);
export const annotateMainnetAccessCheckFailure = mainnetChecks.annotate;
export const snapshotMainnetAccessCheckFailure = mainnetChecks.snapshot;

const redPacketCopyFailures = rootDiagnosticStore<{
  copyFailureReason: RedPacketCopyFailureReason;
  documentFocused: RedPacketDocumentFocused;
}>(value =>
  closedDiagnosticPair(value, {
    copyFailureReason: RED_PACKET_COPY_FAILURE_REASONS,
    documentFocused: RED_PACKET_DOCUMENT_FOCUSED
  })
);
export const annotateRedPacketCopyFailure = redPacketCopyFailures.annotate;
export const snapshotRedPacketCopyFailure = redPacketCopyFailures.snapshot;
