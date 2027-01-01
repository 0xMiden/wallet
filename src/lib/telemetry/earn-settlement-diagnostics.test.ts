import { APIError } from '@epoch-protocol/epoch-intents-sdk';

import {
  annotateEarnSettlement,
  buildEarnSettlementDiagnostics,
  classifyEarnSettlementError,
  EARN_SETTLEMENT_ERROR_CLASSES,
  EARN_SETTLEMENT_FROM_PHASES,
  EARN_SETTLEMENT_STEPS,
  EARN_SETTLEMENT_SUBMISSION_STATES,
  snapshotEarnSettlement
} from './earn-settlement-diagnostics';

describe('earn-settlement-diagnostics', () => {
  const FAKE_HEX = `0x${'ab'.repeat(32)}`;
  const FAKE_ADDRESS = 'mtst1qfakeearnsettlement0000000000';
  const FAKE_EVM = '0x1111222233334444555566667777888899990000';
  const FAKE_NONCE = '98765432101234567890';
  const FAKE_AMOUNT = '123456789';
  const FAKE_URL = 'https://allocator.example.test/compact';

  it('builds closed diagnostics for known phases, submission states, and steps', () => {
    expect(
      buildEarnSettlementDiagnostics({
        fromPhase: 'delivering',
        submissionState: 'accepted',
        step: 'delivery_poll_destination_failed',
        error: 'The withdrawal intent failed on Epoch.'
      })
    ).toEqual({
      earnSettlementFromPhase: 'delivering',
      earnSettlementSubmissionState: 'accepted',
      earnSettlementStep: 'delivery_poll_destination_failed',
      earnSettlementErrorClass: 'epoch_intent_failed'
    });

    expect(
      buildEarnSettlementDiagnostics({
        fromPhase: 'redeeming',
        submissionState: undefined,
        step: 'resume_stale_timeout',
        error: 'Withdrawal timed out.'
      })
    ).toEqual({
      earnSettlementFromPhase: 'redeeming',
      earnSettlementSubmissionState: 'absent',
      earnSettlementStep: 'resume_stale_timeout',
      earnSettlementErrorClass: 'timeout'
    });

    expect(
      buildEarnSettlementDiagnostics({
        fromPhase: 'redeeming',
        submissionState: 'preparing',
        step: 'resume_missing_nonce',
        error: 'Withdrawal was interrupted before it was submitted.'
      })
    ).toEqual({
      earnSettlementFromPhase: 'redeeming',
      earnSettlementSubmissionState: 'preparing',
      earnSettlementStep: 'resume_missing_nonce',
      earnSettlementErrorClass: 'interrupted'
    });
  });

  it('falls back to closed labels for unrecognized row metadata and missing step', () => {
    expect(
      buildEarnSettlementDiagnostics({
        fromPhase: `unexpected ${FAKE_ADDRESS}`,
        submissionState: `state ${FAKE_HEX}`,
        step: `step ${FAKE_NONCE}`,
        error: `raw failure ${FAKE_EVM} ${FAKE_AMOUNT} ${FAKE_URL}`
      })
    ).toEqual({
      earnSettlementFromPhase: 'unknown',
      earnSettlementSubmissionState: 'unknown',
      earnSettlementStep: 'unrecorded',
      earnSettlementErrorClass: 'other'
    });

    expect(
      buildEarnSettlementDiagnostics({
        fromPhase: 'redeeming',
        submissionState: 'absent',
        step: 'resume_stale_timeout',
        error: 'timeout'
      }).earnSettlementSubmissionState
    ).toBe('unknown');
    expect(
      buildEarnSettlementDiagnostics({
        fromPhase: 'redeeming',
        submissionState: undefined,
        step: 'resume_stale_timeout',
        error: 'timeout'
      }).earnSettlementSubmissionState
    ).toBe('absent');
  });

  it('classifies APIError HTTP statuses without leaking raw error text or numbers', () => {
    expect(
      classifyEarnSettlementError('retry_allocation_solve', new APIError(`rate limit ${FAKE_URL} ${FAKE_EVM}`, 429))
    ).toBe('http_429');
    expect(classifyEarnSettlementError('retry_allocation_solve', new APIError(`denied ${FAKE_ADDRESS}`, 401))).toBe(
      'http_access_denied'
    );
    expect(classifyEarnSettlementError('retry_allocation_solve', new APIError(`forbidden ${FAKE_NONCE}`, 403))).toBe(
      'http_access_denied'
    );
    expect(classifyEarnSettlementError('retry_allocation_solve', new APIError(`bad request ${FAKE_AMOUNT}`, 400))).toBe(
      'http_4xx'
    );
    expect(classifyEarnSettlementError('retry_allocation_solve', new APIError(`upstream ${FAKE_HEX}`, 503))).toBe(
      'http_5xx'
    );
    expect(classifyEarnSettlementError('retry_allocation_solve', new APIError('request timed out', undefined))).toBe(
      'timeout'
    );
    expect(classifyEarnSettlementError('retry_allocation_solve', new APIError(`weird ${FAKE_URL}`, 999))).toBe('other');
  });

  it('maps generic error categories and keeps auth scrubbed as access_denied', () => {
    expect(classifyEarnSettlementError('retry_allocation_solve', new Error('Request timed out'))).toBe('timeout');
    expect(classifyEarnSettlementError('retry_allocation_solve', new Error('Failed to fetch'))).toBe('network');
    expect(classifyEarnSettlementError('retry_allocation_solve', new Error('RPC rejected call'))).toBe('rpc');
    expect(classifyEarnSettlementError('retry_allocation_solve', new Error('proving failed'))).toBe('proving');
    expect(classifyEarnSettlementError('retry_allocation_solve', new Error('IndexedDB quota exceeded'))).toBe(
      'storage'
    );
    expect(classifyEarnSettlementError('retry_allocation_solve', new Error('unauthorized request'))).toBe(
      'access_denied'
    );
    expect(classifyEarnSettlementError('retry_allocation_solve', new Error('invalid payload'))).toBe('validation');
    expect(classifyEarnSettlementError('retry_allocation_solve', `thrown string ${FAKE_HEX}`)).toBe('other');
    expect(classifyEarnSettlementError('retry_allocation_solve', undefined)).toBe('unavailable');
    expect(classifyEarnSettlementError('retry_allocation_solve', '')).toBe('unavailable');
  });

  it('handles hostile throwing objects safely when classifying', () => {
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('revoked');
        }
      }
    );
    expect(classifyEarnSettlementError('retry_allocation_solve', hostile)).toBe('other');
    expect(
      buildEarnSettlementDiagnostics({
        fromPhase: 'delivering',
        submissionState: 'prepared',
        step: 'retry_allocation_solve',
        error: hostile
      }).earnSettlementErrorClass
    ).toBe('other');
  });

  it('only accepts exact closed 4-field objects on the root error', () => {
    const root = new Error('settlement failed');
    const valid = {
      earnSettlementFromPhase: EARN_SETTLEMENT_FROM_PHASES[1],
      earnSettlementSubmissionState: EARN_SETTLEMENT_SUBMISSION_STATES[2],
      earnSettlementStep: EARN_SETTLEMENT_STEPS[0],
      earnSettlementErrorClass: EARN_SETTLEMENT_ERROR_CLASSES[0]
    };
    annotateEarnSettlement(root, valid);
    expect(snapshotEarnSettlement(root)).toEqual(valid);
    expect(snapshotEarnSettlement(new Error('wrapper', { cause: root }))).toBeUndefined();

    annotateEarnSettlement(root, { ...valid, extra: FAKE_HEX });
    expect(snapshotEarnSettlement(root)).toBeUndefined();

    const getterObject = { ...valid };
    Object.defineProperty(getterObject, 'earnSettlementFromPhase', { get: () => 'delivering', enumerable: true });
    annotateEarnSettlement(root, getterObject);
    expect(snapshotEarnSettlement(root)).toBeUndefined();

    annotateEarnSettlement(root, {
      ...valid,
      earnSettlementErrorClass: `auth_${FAKE_ADDRESS}`
    });
    expect(snapshotEarnSettlement(root)).toBeUndefined();
  });
});
