import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { BRIDGE_SOURCE_ROUTES } from './bridge-receive-failure';
import { annotateCrash, snapshotCrashDiagnostics } from './crash-diagnostics';
import { SUBMIT_ENDPOINTS, SUBMIT_GRPC_STATUSES } from './transaction-failure';
import {
  BRIDGE_DEPOSIT_NOTICE_REASONS,
  BRIDGE_DEPOSIT_NOTICE_ROUTES,
  BRIDGE_DEPOSIT_NOTICE_STEPS,
  BRIDGE_DEPOSIT_RESERVE_CAUSES,
  BRIDGE_DEPOSIT_SUBMIT_PRODUCERS,
  DAPP_APPROVAL_REQUEST_TYPES,
  DEADLETTER_NOTE_REASONS,
  MIDEN_NAME_REGISTRATION_CLAIM_FAILURES,
  MIDEN_NAME_REGISTRATION_STATUS_FAILURES,
  PERPS_FUNDING_QUOTE_FAILURES,
  PERPS_FUNDING_QUOTE_PRODUCERS,
  PERPS_ORDER_ERROR_CODES,
  PERPS_ORDER_SUBMIT_ORIGINS,
  PREDICTIONS_ERROR_CODES,
  PREDICTIONS_WITHDRAW_PRODUCERS,
  RED_PACKET_COPY_FAILURE_REASONS,
  RED_PACKET_COPY_METHODS,
  RED_PACKET_DOCUMENT_FOCUSED,
  UI_FAILURE_KINDS,
  annotateRedPacketCopyFailure,
  annotateUiProducer,
  classifyPerpsFundingQuoteFailure,
  classifyRedPacketCopyFailureReason,
  snapshotRedPacketCopyFailure,
  snapshotUiProducer,
  toDappApprovalRequestType,
  toPerpsOrderErrorCode,
  toPredictionsErrorCode,
  validateUiEvidence,
  annotatePendingRetry,
  snapshotPendingRetry,
  annotateRecipientValidation,
  snapshotRecipientValidation
} from './ui-producer-diagnostics';
const evidence = { kind: 'pending_retry', pendingRetryReason: 'row_missing' } as const;
it('loads producer diagnostics without loading transaction failure reporting', () => {
  const source = readFileSync(join(__dirname, 'ui-producer-diagnostics.ts'), 'utf8');
  expect(source).not.toMatch(/from\s+['"]\.\/transaction-failure['"]/);
  jest.doMock('./transaction-failure', () => {
    throw new Error('producer diagnostics loaded transaction failure reporting');
  });
  try {
    expect(() =>
      jest.isolateModules(() => {
        jest.requireActual('./ui-producer-diagnostics');
      })
    ).not.toThrow();
  } finally {
    jest.dontMock('./transaction-failure');
  }
});

it('binds the exact reporting root and pair, clearing invalid reused evidence', () => {
  const error = new Error('private');
  annotateCrash(error, { userErrorId: 'raw_pending_activity_retry_failed', userErrorSurface: 'notice' });
  annotateUiProducer(error, 'raw_pending_activity_retry_failed', 'notice', evidence);
  expect(snapshotCrashDiagnostics(error)).toHaveProperty('pendingRetryReason', 'row_missing');
  expect(snapshotCrashDiagnostics(new Error('wrapper', { cause: error }))).not.toHaveProperty('pendingRetryReason');
  expect(
    snapshotUiProducer(new Error('wrapper', { cause: error }), 'raw_pending_activity_retry_failed', 'notice')
  ).toBeUndefined();
  annotateCrash(error, { userErrorId: 'invalidAmount', userErrorSurface: 'field' });
  annotateCrash(error, { userErrorId: 'raw_pending_activity_retry_failed', userErrorSurface: 'notice' });
  expect(snapshotCrashDiagnostics(error)).not.toHaveProperty('pendingRetryReason');
  annotateUiProducer(error, 'raw_pending_activity_retry_failed', 'notice', evidence);
  annotateUiProducer(error, 'raw_pending_activity_retry_failed', 'notice', {
    ...evidence,
    pendingRetryReason: 'private'
  });
  expect(snapshotUiProducer(error, 'raw_pending_activity_retry_failed', 'notice')).toBeUndefined();
});
it('does not invoke getters, coercion, cause or hostile descriptor traps outside containment', () => {
  const getter = jest.fn(() => 'pending_retry');
  const values = [
    Object.defineProperty({}, 'kind', { get: getter }),
    new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('private');
        }
      }
    ),
    { ...evidence, raw: 'private' },
    null,
    'private'
  ];
  for (const value of values)
    expect(validateUiEvidence('raw_pending_activity_retry_failed', 'notice', value)).toBeUndefined();
  expect(getter).not.toHaveBeenCalled();
});

it('accepts only closed endpoint and gRPC status evidence for the network rejection notice', () => {
  const evidence = {
    kind: 'submission_rejected',
    submissionRejectedEndpoint: 'submit_proven_transaction',
    submissionRejectedStatus: 'invalid_argument'
  } as const;
  const root = new Error(
    'private account mtst1private transaction 0x1234567890abcdef amount 4200 host private.example'
  );
  annotateCrash(root, { userErrorId: 'submissionRejectedByNetwork', userErrorSurface: 'notice' });
  annotateUiProducer(root, 'submissionRejectedByNetwork', 'notice', evidence);

  expect(snapshotCrashDiagnostics(root)).toEqual({
    userErrorId: 'submissionRejectedByNetwork',
    userErrorSurface: 'notice',
    submissionRejectedEndpoint: 'submit_proven_transaction',
    submissionRejectedStatus: 'invalid_argument'
  });
  expect(validateUiEvidence('submissionRejectedByNetwork', 'notice', evidence)).toEqual(evidence);
  expect(validateUiEvidence('submissionUnanswered', 'status_screen', evidence)).toBeUndefined();
  expect(
    validateUiEvidence('submissionRejectedByNetwork', 'notice', {
      ...evidence,
      submissionRejectedEndpoint: 'https://private.example/rpc'
    })
  ).toBeUndefined();
  expect(validateUiEvidence('submissionRejectedByNetwork', 'notice', { ...evidence, raw: 'private' })).toBeUndefined();
  expect(SUBMIT_ENDPOINTS).toContain(evidence.submissionRejectedEndpoint);
  expect(SUBMIT_GRPC_STATUSES).toContain(evidence.submissionRejectedStatus);
  expect(JSON.stringify(snapshotCrashDiagnostics(root))).not.toMatch(
    /mtst1private|1234567890abcdef|4200|private\.example/
  );
});
it('keeps service and validator roots separate from causes and clears invalid reannotations', () => {
  const error = new Error('private');
  annotatePendingRetry(error, 'guardian_hold');
  annotateRecipientValidation(error, 'decoder_throw');
  expect(snapshotPendingRetry(error)).toBe('guardian_hold');
  expect(snapshotRecipientValidation(error)).toBe('decoder_throw');
  expect(snapshotPendingRetry(new Error('wrapper', { cause: error }))).toBeUndefined();
  annotatePendingRetry(error, 'private');
  annotateRecipientValidation(error, undefined);
  expect(snapshotPendingRetry(error)).toBeUndefined();
  expect(snapshotRecipientValidation(error)).toBeUndefined();
});

it.each(['declared_network', 'genesis_header'])('retains only the exact backup %s producer category', stage => {
  const value = { kind: 'backup_network_failure', backupNetworkFailureStage: stage };
  const root = new Error('private account 0x1234 password amount 123.45');
  annotateCrash(root, { userErrorId: 'encryptedWalletFileWrongNetwork', userErrorSurface: 'field' });
  annotateUiProducer(root, 'encryptedWalletFileWrongNetwork', 'field', value);
  expect(snapshotCrashDiagnostics(root)).toEqual({
    userErrorId: 'encryptedWalletFileWrongNetwork',
    userErrorSurface: 'field',
    backupNetworkFailureStage: stage
  });
  expect(
    snapshotUiProducer(new Error('wrapper', { cause: root }), 'encryptedWalletFileWrongNetwork', 'field')
  ).toBeUndefined();
});

it('refuses private, inherited, accessor and trapped backup evidence and clears reused roots', () => {
  const canary = 'private-file-network-genesis-password-identifier';
  const valid = { kind: 'backup_network_failure', backupNetworkFailureStage: 'declared_network' };
  const getter = jest.fn(() => canary);
  const hostile = [
    { ...valid, backupNetworkFailureStage: canary },
    { ...valid, file: canary },
    Object.create(valid),
    Object.defineProperty({ kind: valid.kind }, 'backupNetworkFailureStage', { get: getter }),
    new Proxy(valid, {
      ownKeys() {
        throw new Error(canary);
      }
    })
  ];
  const root = new Error(canary);
  for (const value of hostile) {
    annotateUiProducer(root, 'encryptedWalletFileWrongNetwork', 'field', valid);
    annotateUiProducer(root, 'encryptedWalletFileWrongNetwork', 'field', value);
    expect(snapshotUiProducer(root, 'encryptedWalletFileWrongNetwork', 'field')).toBeUndefined();
  }
  for (const [id, surface] of [
    ['encryptedWalletFileMalformed', 'field'],
    ['encryptedWalletFileWrongNetwork', 'inline'],
    ['encryptedWalletFileWrongNetwork', 'notice']
  ])
    expect(validateUiEvidence(id, surface, valid)).toBeUndefined();
  expect(getter).not.toHaveBeenCalled();
  annotateUiProducer(root, 'encryptedWalletFileWrongNetwork', 'field', valid);
  expect(snapshotUiProducer(root, 'encryptedWalletFileWrongNetwork', 'inline')).toBeUndefined();
  annotateCrash(root, { userErrorId: 'encryptedWalletFileMalformed', userErrorSurface: 'field' });
  annotateCrash(root, { userErrorId: 'encryptedWalletFileWrongNetwork', userErrorSurface: 'field' });
  expect(snapshotCrashDiagnostics(root)).not.toHaveProperty('backupNetworkFailureStage');
  expect(JSON.stringify(snapshotCrashDiagnostics(root))).not.toContain(canary);
});

it.each(['snapshot', 'file_preparation', 'browser_handoff'])(
  'retains only the closed backup export %s stage on the generic inline warning',
  stage => {
    const id = 'encryptedWalletFileExportFailedDesc';
    const value = { kind: 'backup_export_failure', backupExportFailureStage: stage };
    const root = new Error('synthetic export failure details');
    annotateCrash(root, { userErrorId: id, userErrorSurface: 'inline' });
    annotateUiProducer(root, id, 'inline', value);

    expect(validateUiEvidence(id, 'inline', value)).toEqual(value);
    expect(snapshotCrashDiagnostics(root)).toEqual({
      userErrorId: id,
      userErrorSurface: 'inline',
      backupExportFailureStage: stage
    });
  }
);

it('discards backup export stage evidence with a wrong pair, unknown value, or extra field', () => {
  const id = 'encryptedWalletFileExportFailedDesc';
  const canary = 'synthetic export failure details';
  const value = { kind: 'backup_export_failure', backupExportFailureStage: 'snapshot' };
  expect(validateUiEvidence('encryptedWalletFileExportFailedAccount', 'inline', value)).toBeUndefined();
  expect(validateUiEvidence(id, 'notice', value)).toBeUndefined();
  expect(validateUiEvidence(id, 'inline', { ...value, backupExportFailureStage: canary })).toBeUndefined();
  const root = new Error(canary);
  annotateCrash(root, { userErrorId: id, userErrorSurface: 'inline' });
  annotateUiProducer(root, id, 'inline', value);
  annotateUiProducer(root, id, 'inline', { ...value, detail: canary });
  expect(snapshotCrashDiagnostics(root)).toEqual({ userErrorId: id, userErrorSurface: 'inline' });
});

it('keeps confirmation origin on its exact notice and drops other input', () => {
  const id = 'raw_confirm_approval_failed';
  const value = { kind: 'confirm_approval_failure', confirmApprovalFailureOrigin: 'decline' };
  expect(validateUiEvidence(id, 'inline', value)).toBeUndefined();
  expect(validateUiEvidence('confirmError', 'notice', value)).toBeUndefined();
  expect(validateUiEvidence(id, 'notice', { ...value, confirmApprovalFailureOrigin: 'private' })).toBeUndefined();

  const root = new Error('synthetic confirmation failure');
  annotateCrash(root, { userErrorId: id, userErrorSurface: 'notice' });
  annotateUiProducer(root, id, 'notice', value);
  expect(snapshotCrashDiagnostics(root)).toEqual({
    userErrorId: id,
    userErrorSurface: 'notice',
    confirmApprovalFailureOrigin: 'decline'
  });
  annotateUiProducer(root, id, 'notice', { ...value, detail: 'private' });
  expect(snapshotCrashDiagnostics(root)).toEqual({ userErrorId: id, userErrorSurface: 'notice' });
});

it('attaches only the closed Guardian outage reason to its inline banner', () => {
  const id = 'connectivityGuardianBody';
  const reason = { kind: 'guardian_outage', guardianOutageReason: 'request_timeout_fuse' };
  const error = new Error('private diagnostic');
  annotateCrash(error, { userErrorId: id, userErrorSurface: 'inline' });
  annotateUiProducer(error, id, 'inline', reason);
  expect(snapshotCrashDiagnostics(error)).toHaveProperty('guardianOutageReason', 'request_timeout_fuse');
  expect(validateUiEvidence('connectivityNodeBody', 'inline', reason)).toBeUndefined();
  expect(validateUiEvidence(id, 'notice', reason)).toBeUndefined();
  for (const payload of [
    { ...reason, guardianOutageReason: 'fetch failed from https://private.example/rpc' },
    { ...reason, accountId: 'private-account' },
    { ...reason, url: 'https://private.example/rpc' },
    { ...reason, error: new Error('private diagnostic') }
  ]) {
    annotateUiProducer(error, id, 'inline', payload);
    expect(snapshotCrashDiagnostics(error)).not.toHaveProperty('guardianOutageReason');
    expect(validateUiEvidence(id, 'inline', payload)).toBeUndefined();
  }
});

it('accepts only closed 1Click dry quote failure categories on inline and notice warnings', () => {
  const evidence = { kind: 'one_click_quote', oneClickQuoteFailure: 'upstream' };
  expect(validateUiEvidence('oneClickQuoteUnavailable', 'inline', evidence)).toEqual(evidence);
  expect(validateUiEvidence('oneClickQuoteUnavailable', 'notice', evidence)).toEqual(evidence);
  expect(validateUiEvidence('oneClickQuoteUnavailable', 'review', evidence)).toBeUndefined();
  expect(
    validateUiEvidence('oneClickQuoteUnavailable', 'inline', { ...evidence, oneClickQuoteFailure: 'private' })
  ).toBeUndefined();
  expect(
    validateUiEvidence('oneClickQuoteUnavailable', 'notice', { ...evidence, oneClickQuoteFailure: 'private' })
  ).toBeUndefined();
  expect(validateUiEvidence('oneClickQuoteUnavailable', 'inline', { ...evidence, raw: 'private' })).toBeUndefined();
  expect(validateUiEvidence('oneClickQuoteUnavailable', 'notice', { ...evidence, raw: 'private' })).toBeUndefined();
});

it('accepts only closed perps order submit origin and error code evidence on inline warnings', () => {
  const id = 'perpsOrderSubmitFailed';
  for (const origin of PERPS_ORDER_SUBMIT_ORIGINS) {
    for (const code of PERPS_ORDER_ERROR_CODES) {
      const value = { kind: 'perps_order_submit', perpsOrderSubmitOrigin: origin, perpsOrderErrorCode: code };
      expect(validateUiEvidence(id, 'inline', value)).toEqual(value);
    }
  }
  expect(toPerpsOrderErrorCode('INSUFFICIENT_MARGIN')).toBe('insufficient_margin');
  expect(toPerpsOrderErrorCode('WOULD_MATCH')).toBe('would_match');
  expect(toPerpsOrderErrorCode('INVALID_TICK')).toBe('invalid_tick');
  expect(toPerpsOrderErrorCode('MIN_NOTIONAL')).toBe('min_notional');
  expect(toPerpsOrderErrorCode('AGENT_UNAPPROVED')).toBe('agent_unapproved');
  expect(toPerpsOrderErrorCode('ORACLE_BAND')).toBe('oracle_band');
  expect(toPerpsOrderErrorCode('CLOSE_ONLY')).toBe('close_only');
  expect(toPerpsOrderErrorCode('STALE_PRICE')).toBe('stale_price');
  expect(toPerpsOrderErrorCode('NONCE_REJECTED')).toBe('nonce_rejected');
  expect(toPerpsOrderErrorCode('RATE_LIMITED')).toBe('rate_limited');
  expect(toPerpsOrderErrorCode('NETWORK')).toBe('network');
  expect(toPerpsOrderErrorCode('USER_REJECTED')).toBe('user_rejected');
  expect(toPerpsOrderErrorCode('UNKNOWN')).toBe('unknown');
  expect(toPerpsOrderErrorCode('toString')).toBe('unknown');
  expect(toPerpsOrderErrorCode('__proto__')).toBe('unknown');
  expect(toPerpsOrderErrorCode('mtst1private 0xdeadbeef 42000')).toBe('unknown');

  const valid = {
    kind: 'perps_order_submit',
    perpsOrderSubmitOrigin: 'place_order',
    perpsOrderErrorCode: 'insufficient_margin'
  } as const;
  const canary = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe 0xdeadbeef 42000';
  const root = new Error(canary);
  annotateCrash(root, { userErrorId: id, userErrorSurface: 'inline' });
  annotateUiProducer(root, id, 'inline', valid);
  expect(snapshotCrashDiagnostics(root)).toEqual({
    userErrorId: id,
    userErrorSurface: 'inline',
    perpsOrderSubmitOrigin: 'place_order',
    perpsOrderErrorCode: 'insufficient_margin'
  });
  expect(validateUiEvidence(id, 'notice', valid)).toBeUndefined();
  expect(validateUiEvidence('invalidAmount', 'inline', valid)).toBeUndefined();

  const getter = jest.fn(() => 'place_order');
  for (const hostile of [
    { ...valid, perpsOrderSubmitOrigin: canary },
    { ...valid, perpsOrderErrorCode: 'INSUFFICIENT_MARGIN' },
    { ...valid, amount: canary },
    Object.create(valid),
    Object.defineProperty(
      { kind: valid.kind, perpsOrderErrorCode: valid.perpsOrderErrorCode },
      'perpsOrderSubmitOrigin',
      {
        enumerable: true,
        get: getter
      }
    )
  ]) {
    annotateUiProducer(root, id, 'inline', valid);
    annotateUiProducer(root, id, 'inline', hostile);
    expect(snapshotCrashDiagnostics(root)).toEqual({ userErrorId: id, userErrorSurface: 'inline' });
  }
  expect(getter).not.toHaveBeenCalled();
  expect(JSON.stringify(snapshotCrashDiagnostics(root))).not.toContain(canary);
});

it('accepts only closed bridge deposit notice diagnostics on raw_bridge_deposit_failed/notice', () => {
  const id = 'raw_bridge_deposit_failed';
  for (const step of BRIDGE_DEPOSIT_NOTICE_STEPS) {
    for (const route of BRIDGE_DEPOSIT_NOTICE_ROUTES) {
      for (const reason of BRIDGE_DEPOSIT_NOTICE_REASONS) {
        const value = {
          kind: 'bridge_deposit_notice',
          bridgeDepositNoticeStep: step,
          bridgeDepositNoticeRoute: route,
          bridgeDepositNoticeReason: reason
        };
        expect(validateUiEvidence(id, 'notice', value)).toEqual(value);
      }
    }
  }

  const valid = {
    kind: 'bridge_deposit_notice',
    bridgeDepositNoticeStep: 'address',
    bridgeDepositNoticeRoute: 'usdcx',
    bridgeDepositNoticeReason: 'terms_circle_changed'
  } as const;
  const canary = '0x9a2f6A2C2b5E7D2bC1a0F4b47cCF4d5F1A0dE9b3 mtst1qprivate 123.456 tx-42';
  const root = new Error(canary);
  annotateCrash(root, { userErrorId: id, userErrorSurface: 'notice' });
  annotateUiProducer(root, id, 'notice', valid);
  expect(snapshotCrashDiagnostics(root)).toEqual({
    userErrorId: id,
    userErrorSurface: 'notice',
    bridgeDepositNoticeStep: 'address',
    bridgeDepositNoticeRoute: 'usdcx',
    bridgeDepositNoticeReason: 'terms_circle_changed'
  });
  expect(validateUiEvidence(id, 'status_screen', valid)).toBeUndefined();
  expect(validateUiEvidence('raw_bridge_deposit_submit_failed', 'notice', valid)).toBeUndefined();
  expect(validateUiEvidence('usdcxForwardQuoteUnavailable', 'notice', valid)).toBeUndefined();

  const getter = jest.fn(() => 'address');
  for (const hostile of [
    { ...valid, bridgeDepositNoticeStep: canary },
    { ...valid, bridgeDepositNoticeRoute: 'solana' },
    { ...valid, bridgeDepositNoticeReason: canary },
    { ...valid, amount: '123.456' },
    Object.create(valid),
    Object.defineProperty(
      {
        kind: valid.kind,
        bridgeDepositNoticeRoute: valid.bridgeDepositNoticeRoute,
        bridgeDepositNoticeReason: valid.bridgeDepositNoticeReason
      },
      'bridgeDepositNoticeStep',
      { enumerable: true, get: getter }
    )
  ]) {
    annotateUiProducer(root, id, 'notice', valid);
    annotateUiProducer(root, id, 'notice', hostile);
    expect(snapshotCrashDiagnostics(root)).toEqual({ userErrorId: id, userErrorSurface: 'notice' });
  }
  expect(getter).not.toHaveBeenCalled();
  expect(JSON.stringify(snapshotCrashDiagnostics(root))).not.toContain('0x9a2f');
  expect(JSON.stringify(snapshotCrashDiagnostics(root))).not.toContain('mtst1qprivate');
  expect(JSON.stringify(snapshotCrashDiagnostics(root))).not.toContain('123.456');
  expect(JSON.stringify(snapshotCrashDiagnostics(root))).not.toContain('tx-42');
});

it('accepts only closed bridge deposit reserve-unavailable diagnostics on raw_bridge_deposit_failed/notice', () => {
  const id = 'raw_bridge_deposit_failed';
  for (const route of BRIDGE_DEPOSIT_NOTICE_ROUTES) {
    for (const cause of BRIDGE_DEPOSIT_RESERVE_CAUSES) {
      const value = {
        kind: 'bridge_deposit_reserve_unavailable',
        bridgeDepositNoticeStep: 'amount',
        bridgeDepositNoticeRoute: route,
        bridgeDepositNoticeReason: 'reserve_unavailable',
        bridgeDepositReserveCause: cause
      };
      expect(validateUiEvidence(id, 'notice', value)).toEqual(value);
    }
  }

  const valid = {
    kind: 'bridge_deposit_reserve_unavailable',
    bridgeDepositNoticeStep: 'amount',
    bridgeDepositNoticeRoute: 'epoch',
    bridgeDepositNoticeReason: 'reserve_unavailable',
    bridgeDepositReserveCause: 'epoch_asset_unresolved'
  } as const;
  const canary = '0x9a2f6A2C2b5E7D2bC1a0F4b47cCF4d5F1A0dE9b3 420.50 mtst1qprivate';
  const root = new Error(canary);
  annotateCrash(root, { userErrorId: id, userErrorSurface: 'notice' });
  annotateUiProducer(root, id, 'notice', valid);
  expect(snapshotCrashDiagnostics(root)).toEqual({
    userErrorId: id,
    userErrorSurface: 'notice',
    bridgeDepositNoticeStep: 'amount',
    bridgeDepositNoticeRoute: 'epoch',
    bridgeDepositNoticeReason: 'reserve_unavailable',
    bridgeDepositReserveCause: 'epoch_asset_unresolved'
  });
  expect(validateUiEvidence(id, 'inline', valid)).toBeUndefined();
  expect(validateUiEvidence('raw_bridge_deposit_submit_failed', 'notice', valid)).toBeUndefined();

  const getter = jest.fn(() => 'price_missing');
  for (const hostile of [
    { ...valid, bridgeDepositNoticeStep: 'address' },
    { ...valid, bridgeDepositNoticeReason: 'epoch_quote_failed' },
    { ...valid, bridgeDepositReserveCause: 'epoch_token_unresolved' },
    { ...valid, bridgeDepositReserveCause: canary },
    { ...valid, extra: canary },
    Object.create(valid),
    Object.defineProperty(
      {
        kind: valid.kind,
        bridgeDepositNoticeStep: valid.bridgeDepositNoticeStep,
        bridgeDepositNoticeRoute: valid.bridgeDepositNoticeRoute,
        bridgeDepositNoticeReason: valid.bridgeDepositNoticeReason
      },
      'bridgeDepositReserveCause',
      { enumerable: true, get: getter }
    )
  ]) {
    annotateUiProducer(root, id, 'notice', valid);
    annotateUiProducer(root, id, 'notice', hostile);
    expect(snapshotCrashDiagnostics(root)).toEqual({ userErrorId: id, userErrorSurface: 'notice' });
  }
  expect(getter).not.toHaveBeenCalled();
});

it('accepts only closed deadletterNoteReason diagnostics on deadletter notice pairs', () => {
  expect(DEADLETTER_NOTE_REASONS).toEqual(['transport', 'malformed', 'rejected', 'unavailable', 'mixed']);
  const ids = ['deadletteredNotesBodyOne', 'deadletteredNotesBody'] as const;

  for (const id of ids) {
    for (const reason of DEADLETTER_NOTE_REASONS) {
      const value = { kind: 'deadletter_notes', deadletterNoteReason: reason };
      expect(validateUiEvidence(id, 'inline', value)).toEqual(value);
    }
  }

  const sample = { kind: 'deadletter_notes', deadletterNoteReason: 'malformed' } as const;
  const canary = '0x1122334455667788 mtst1qsyntheticnote 420.50 attempts=9';
  const root = new Error(canary);
  annotateCrash(root, { userErrorId: 'deadletteredNotesBodyOne', userErrorSurface: 'inline' });
  annotateUiProducer(root, 'deadletteredNotesBodyOne', 'inline', sample);
  expect(snapshotCrashDiagnostics(root)).toEqual({
    userErrorId: 'deadletteredNotesBodyOne',
    userErrorSurface: 'inline',
    deadletterNoteReason: 'malformed'
  });
  expect(
    snapshotUiProducer(new Error('wrapper', { cause: root }), 'deadletteredNotesBodyOne', 'inline')
  ).toBeUndefined();

  expect(validateUiEvidence('deadletteredNotesBodyOne', 'notice', sample)).toBeUndefined();
  expect(validateUiEvidence('deadletteredNotesBody', 'notice', sample)).toBeUndefined();
  expect(validateUiEvidence('invalidAmount', 'inline', sample)).toBeUndefined();

  const getter = jest.fn(() => 'transport');
  for (const hostile of [
    { ...sample, deadletterNoteReason: canary },
    { ...sample, deadletterNoteReason: 'toString' },
    { ...sample, deadletterNoteReason: '__proto__' },
    { ...sample, deadletterNoteReason: ['transport'] },
    { ...sample, noteId: canary },
    { ...sample, count: 1 },
    Object.create(sample),
    Object.defineProperty({ kind: sample.kind }, 'deadletterNoteReason', { enumerable: true, get: getter }),
    new Proxy(sample, {
      ownKeys() {
        throw new Error(canary);
      }
    })
  ]) {
    annotateUiProducer(root, 'deadletteredNotesBodyOne', 'inline', sample);
    annotateUiProducer(root, 'deadletteredNotesBodyOne', 'inline', hostile);
    expect(snapshotCrashDiagnostics(root)).toEqual({
      userErrorId: 'deadletteredNotesBodyOne',
      userErrorSurface: 'inline'
    });
  }
  expect(getter).not.toHaveBeenCalled();
  expect(JSON.stringify(snapshotCrashDiagnostics(root))).not.toContain('0x1122334455667788');
  expect(JSON.stringify(snapshotCrashDiagnostics(root))).not.toContain('mtst1qsyntheticnote');
  expect(JSON.stringify(snapshotCrashDiagnostics(root))).not.toContain('420.50');
  expect(JSON.stringify(snapshotCrashDiagnostics(root))).not.toContain('attempts=9');
});

it('accepts only closed miden name registration diagnostics scoped by surface', () => {
  for (const failure of MIDEN_NAME_REGISTRATION_CLAIM_FAILURES) {
    const claim = {
      kind: 'miden_name_registration_claim',
      midenNameRegistrationProducer: 'claim',
      midenNameRegistrationFailure: failure
    };
    expect(validateUiEvidence('raw_miden_name_registration_failed', 'inline', claim)).toEqual(claim);
    expect(validateUiEvidence('raw_miden_name_registration_failed', 'notice', claim)).toBeUndefined();
  }
  for (const failure of MIDEN_NAME_REGISTRATION_STATUS_FAILURES) {
    const status = {
      kind: 'miden_name_registration_status',
      midenNameRegistrationProducer: 'status',
      midenNameRegistrationFailure: failure
    };
    expect(validateUiEvidence('raw_miden_name_registration_failed', 'notice', status)).toEqual(status);
    expect(validateUiEvidence('raw_miden_name_registration_failed', 'inline', status)).toBeUndefined();
  }
  expect(
    validateUiEvidence('raw_miden_name_registration_failed', 'notice', {
      kind: 'miden_name_registration_status',
      midenNameRegistrationProducer: 'status',
      midenNameRegistrationFailure: 'price_changed'
    })
  ).toBeUndefined();
  expect(
    validateUiEvidence('raw_miden_name_registration_failed', 'inline', {
      kind: 'miden_name_registration_claim',
      midenNameRegistrationProducer: 'claim',
      midenNameRegistrationFailure: 'tx_failed'
    })
  ).toBeUndefined();
  for (const shortfall of ['short_payment', 'short_native'] as const) {
    const claimShortfall = {
      kind: 'miden_name_registration_claim',
      midenNameRegistrationProducer: 'claim',
      midenNameRegistrationFailure: shortfall
    };
    expect(validateUiEvidence('raw_miden_name_registration_failed', 'inline', claimShortfall)).toEqual(claimShortfall);
    expect(validateUiEvidence('raw_miden_name_registration_failed', 'notice', claimShortfall)).toBeUndefined();
  }
});

it('accepts only closed predictions withdraw diagnostics and maps raw codes safely', () => {
  expect(toPredictionsErrorCode('RATE_LIMITED')).toBe('rate_limited');
  expect(toPredictionsErrorCode('WITHDRAW_FAILED')).toBe('withdraw_failed');
  expect(toPredictionsErrorCode('__proto__')).toBe('unknown');
  expect(toPredictionsErrorCode('toString')).toBe('unknown');
  for (const producer of PREDICTIONS_WITHDRAW_PRODUCERS) {
    for (const code of PREDICTIONS_ERROR_CODES) {
      const value = {
        kind: 'predictions_withdraw',
        predictionsWithdrawProducer: producer,
        predictionsErrorCode: code
      };
      expect(validateUiEvidence('predictionsWithdrawFailed', 'inline', value)).toEqual(value);
      expect(validateUiEvidence('predictionsWithdrawFailed', 'passcode', value)).toEqual(value);
      expect(validateUiEvidence('predictionsWithdrawFailed', 'notice', value)).toBeUndefined();
    }
  }
  expect(
    validateUiEvidence('predictionsWithdrawFailed', 'inline', {
      kind: 'predictions_withdraw',
      predictionsWithdrawProducer: 'execute_withdraw',
      predictionsErrorCode: 'RATE_LIMITED'
    })
  ).toBeUndefined();
  expect(
    validateUiEvidence('predictionsWithdrawFailed', 'inline', {
      kind: 'predictions_withdraw',
      predictionsWithdrawProducer: 'unknown_producer',
      predictionsErrorCode: 'rate_limited'
    })
  ).toBeUndefined();
  expect(
    validateUiEvidence('predictionsWithdrawFailed', 'inline', {
      kind: 'predictions_withdraw',
      predictionsWithdrawProducer: 'execute_withdraw',
      predictionsErrorCode: 'rate_limited',
      amount: '42'
    })
  ).toBeUndefined();
});

it('accepts only closed perps funding quote diagnostics and classifies quote failures', () => {
  expect(classifyPerpsFundingQuoteFailure(new RangeError('Minimum Arbitrum deposit is $5'))).toBe('below_minimum');
  expect(
    classifyPerpsFundingQuoteFailure(
      new RangeError("Withdrawal amount ($1) must exceed HyperCore's $1 activation reserve")
    )
  ).toBe('below_minimum');
  expect(classifyPerpsFundingQuoteFailure(new RangeError('Invalid USD amount: -1'))).toBe('validation');
  expect(classifyPerpsFundingQuoteFailure(new Error('Missing deposit quote parameters'))).toBe('missing_params');
  expect(classifyPerpsFundingQuoteFailure(new Error('Unable to estimate Miden USDCx burn fee: rpc'))).toBe(
    'burn_fee_unavailable'
  );
  expect(classifyPerpsFundingQuoteFailure(new Error('Perps Arbitrum CCTP funding is unavailable'))).toBe(
    'config_unavailable'
  );
  expect(
    classifyPerpsFundingQuoteFailure(
      new Error('Arbitrum Sepolia Perps CCTP requires Hyperliquid USDC2 (0x1), not Circle testnet USDC')
    )
  ).toBe('config_unavailable');
  expect(
    classifyPerpsFundingQuoteFailure(
      new Error('Arbitrum Sepolia Predictions CCTP requires Hyperliquid USDC2 (0x1), not Circle testnet USDC')
    )
  ).toBe('config_unavailable');
  expect(classifyPerpsFundingQuoteFailure(new Error('Request timed out'))).toBe('timeout');
  expect(classifyPerpsFundingQuoteFailure(new Error('Failed to fetch'))).toBe('network');
  for (const producer of PERPS_FUNDING_QUOTE_PRODUCERS) {
    for (const failure of PERPS_FUNDING_QUOTE_FAILURES) {
      const value = {
        kind: 'perps_funding_quote',
        perpsFundingQuoteProducer: producer,
        perpsFundingQuoteFailure: failure
      };
      expect(validateUiEvidence('perpsFundingQuoteFailed', 'inline', value)).toEqual(value);
      expect(validateUiEvidence('perpsFundingQuoteFailed', 'notice', value)).toBeUndefined();
    }
  }
});

it('accepts only closed bridge deposit submit diagnostics and preserves non-UI bridgeSourceRoute', () => {
  for (const producer of BRIDGE_DEPOSIT_SUBMIT_PRODUCERS) {
    for (const route of BRIDGE_SOURCE_ROUTES) {
      for (const kind of UI_FAILURE_KINDS) {
        const value = {
          kind: 'bridge_deposit_submit',
          bridgeDepositSubmitProducer: producer,
          bridgeSourceRoute: route,
          uiFailureKind: kind
        };
        expect(validateUiEvidence('raw_bridge_deposit_submit_failed', 'review', value)).toEqual(value);
        expect(validateUiEvidence('raw_bridge_deposit_submit_failed', 'notice', value)).toEqual(value);
        expect(validateUiEvidence('raw_bridge_deposit_failed', 'notice', value)).toBeUndefined();
      }
    }
  }

  const nonUi = new Error('bridge tx failed');
  annotateCrash(nonUi, { bridgeSourceRoute: 'cctp_executor' });
  expect(snapshotCrashDiagnostics(nonUi)).toEqual({ bridgeSourceRoute: 'cctp_executor' });

  const inner = new Error('inner bridge error');
  annotateCrash(inner, { bridgeSourceRoute: 'cctp_executor' });
  const uiRoot = new Error('outer ui error', { cause: inner });
  annotateCrash(uiRoot, { userErrorId: 'raw_bridge_deposit_submit_failed', userErrorSurface: 'review' });
  expect(snapshotCrashDiagnostics(uiRoot)).toEqual({
    userErrorId: 'raw_bridge_deposit_submit_failed',
    userErrorSurface: 'review'
  });
  const valid = {
    kind: 'bridge_deposit_submit',
    bridgeDepositSubmitProducer: 'handle_confirm_catch',
    bridgeSourceRoute: 'xreserve',
    uiFailureKind: 'rpc'
  } as const;
  annotateUiProducer(uiRoot, 'raw_bridge_deposit_submit_failed', 'review', valid);
  expect(snapshotCrashDiagnostics(uiRoot)).toEqual({
    userErrorId: 'raw_bridge_deposit_submit_failed',
    userErrorSurface: 'review',
    bridgeDepositSubmitProducer: 'handle_confirm_catch',
    bridgeSourceRoute: 'xreserve',
    uiFailureKind: 'rpc'
  });
});

it('accepts only closed dapp approval failure diagnostics and maps request types safely', () => {
  expect(toDappApprovalRequestType('guardianAuth')).toBe('guardian_request');
  expect(toDappApprovalRequestType('multisigProposalApproval')).toBe('multisig_proposal_approval');
  expect(toDappApprovalRequestType('connect')).toBe('connect');
  expect(toDappApprovalRequestType('sign')).toBe('sign');
  expect(toDappApprovalRequestType('loginSign')).toBe('login_sign');
  expect(toDappApprovalRequestType('transaction')).toBe('transaction');
  expect(toDappApprovalRequestType('consume')).toBe('consume');
  expect(toDappApprovalRequestType('importPrivateNote')).toBe('import_private_note');
  expect(toDappApprovalRequestType('privateData')).toBe('private_data');
  expect(toDappApprovalRequestType('__proto__')).toBeUndefined();
  expect(toDappApprovalRequestType('toString')).toBeUndefined();
  expect(DAPP_APPROVAL_REQUEST_TYPES.every(value => !/auth/i.test(value))).toBe(true);
  for (const requestType of DAPP_APPROVAL_REQUEST_TYPES) {
    for (const kind of UI_FAILURE_KINDS) {
      const value = {
        kind: 'dapp_approval_failure',
        dappApprovalRequestType: requestType,
        uiFailureKind: kind
      };
      expect(validateUiEvidence('raw_dapp_approval_failed', 'notice', value)).toEqual(value);
      expect(validateUiEvidence('raw_dapp_approval_failed', 'inline', value)).toEqual(value);
      expect(validateUiEvidence('raw_confirm_approval_failed', 'notice', value)).toBeUndefined();
    }
  }
  const getter = jest.fn(() => 'connect');
  const hostile = Object.defineProperty(
    { kind: 'dapp_approval_failure', uiFailureKind: 'rpc' },
    'dappApprovalRequestType',
    { enumerable: true, get: getter }
  );
  expect(validateUiEvidence('raw_dapp_approval_failed', 'notice', hostile)).toBeUndefined();
  expect(getter).not.toHaveBeenCalled();
});

it('accepts only closed red packet copy failure diagnostics and classifies errors without leaking text', () => {
  const id = 'redPacketsCopyFailed';
  const canary = 'https://bread.miden.xyz/claim#v=1&p=secret 0xdeadbeef 420.50 pack-99 memo=Gift';
  const makeError = (name: string): unknown =>
    typeof DOMException === 'function' ? new DOMException(canary, name) : Object.assign(new Error(canary), { name });
  expect(classifyRedPacketCopyFailureReason(Object.assign(new Error(canary), { name: 'NotAllowedError' }))).toBe(
    'not_allowed'
  );
  expect(classifyRedPacketCopyFailureReason(makeError('NotAllowedError'))).toBe('not_allowed');
  expect(classifyRedPacketCopyFailureReason(makeError('SecurityError'))).toBe('security_error');
  expect(classifyRedPacketCopyFailureReason(makeError('InvalidStateError'))).toBe('invalid_state');
  expect(classifyRedPacketCopyFailureReason(new TypeError(canary))).toBe('type_error');
  expect(classifyRedPacketCopyFailureReason(new Error(canary))).toBe('other');
  expect(classifyRedPacketCopyFailureReason(canary)).toBe('other');
  expect(classifyRedPacketCopyFailureReason(null)).toBe('other');
  expect(
    classifyRedPacketCopyFailureReason(
      new Proxy(
        {},
        {
          get() {
            throw new Error(canary);
          }
        }
      )
    )
  ).toBe('other');

  expect(RED_PACKET_COPY_METHODS).toEqual(['copy', 'copy_fallback']);
  for (const copyMethod of RED_PACKET_COPY_METHODS) {
    for (const copyFailureReason of RED_PACKET_COPY_FAILURE_REASONS) {
      for (const documentFocused of RED_PACKET_DOCUMENT_FOCUSED) {
        const value = { kind: 'red_packet_copy_failed', copyMethod, copyFailureReason, documentFocused };
        expect(validateUiEvidence(id, 'notice', value)).toEqual(value);
      }
    }
  }

  const valid = {
    kind: 'red_packet_copy_failed',
    copyMethod: 'copy_fallback',
    copyFailureReason: 'not_allowed',
    documentFocused: 'no'
  } as const;
  const root = new Error(canary);
  annotateCrash(root, { userErrorId: id, userErrorSurface: 'notice' });
  annotateUiProducer(root, id, 'notice', valid);
  expect(snapshotCrashDiagnostics(root)).toEqual({
    userErrorId: id,
    userErrorSurface: 'notice',
    copyMethod: 'copy_fallback',
    copyFailureReason: 'not_allowed',
    documentFocused: 'no'
  });
  expect(validateUiEvidence(id, 'inline', valid)).toBeUndefined();
  expect(validateUiEvidence('redPacketsShareFailed', 'notice', valid)).toBeUndefined();

  const getter = jest.fn(() => 'not_allowed');
  for (const hostile of [
    { ...valid, copyMethod: 'system' },
    { ...valid, copyMethod: 'unavailable' },
    { ...valid, copyFailureReason: canary },
    { ...valid, documentFocused: false },
    { ...valid, memo: canary },
    Object.create(valid),
    Object.defineProperty(
      { kind: valid.kind, copyMethod: valid.copyMethod, documentFocused: valid.documentFocused },
      'copyFailureReason',
      { enumerable: true, get: getter }
    )
  ]) {
    annotateUiProducer(root, id, 'notice', valid);
    annotateUiProducer(root, id, 'notice', hostile);
    expect(snapshotCrashDiagnostics(root)).toEqual({ userErrorId: id, userErrorSurface: 'notice' });
  }
  expect(getter).not.toHaveBeenCalled();
  expect(JSON.stringify(snapshotCrashDiagnostics(root))).not.toMatch(/bread\.miden\.xyz|0xdeadbeef|420\.50|pack-99/);

  const target = { shared: false, method: 'copy' };
  annotateRedPacketCopyFailure(target, { copyFailureReason: 'security_error', documentFocused: 'yes' });
  expect(snapshotRedPacketCopyFailure(target)).toEqual({
    copyFailureReason: 'security_error',
    documentFocused: 'yes'
  });
  expect(snapshotRedPacketCopyFailure({ ...target })).toBeUndefined();
  annotateRedPacketCopyFailure(target, { copyFailureReason: canary, documentFocused: 'yes' });
  expect(snapshotRedPacketCopyFailure(target)).toBeUndefined();
});
