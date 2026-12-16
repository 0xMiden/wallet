// The low-gas email alerts: the public names of the alert modules.
export {
  GMAIL_SEND_SCOPE,
  GMAIL_SEND_URL,
  GMAIL_TIMEOUT_MS,
  GOOGLE_REVOKE_URL,
  GOOGLE_TOKEN_URL,
  MAX_ADDRESS_LENGTH,
  MAX_BODY_BYTES,
  MAX_RECIPIENTS,
  MAX_SUBJECT_LENGTH,
  REVOKE_TIMEOUT_MS,
  accessTokenOf,
  isSimpleAddress,
  mimeMessage,
  revokeToken,
  sendEmail,
  type AccessTokenResult,
  type GmailFetch,
  type SendResult
} from './gmail';
export {
  LINE_WIDTH,
  MAX_CHAIN_NAME,
  lowGasEmail,
  oneLine,
  testEmail,
  wrap,
  type EmailText,
  type LowGasItem
} from './message';
export {
  ALERT_THRESHOLD_RELAYS,
  RECOVERY_FACTOR,
  REMINDER_INTERVAL_MS,
  decideAlerts,
  readAlertState,
  restoreUnsent,
  type AlertDecision,
  type AlertKind,
  type AlertNotice,
  type AlertState,
  type ChainAlertState,
  type ChainReading
} from './rule';
export { MAX_SEALED_TEXT_BYTES, SEAL_INFO, SEAL_VERSION, open, seal } from './seal';
