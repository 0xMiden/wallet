import { englishWordlist } from '@miden/hd-key';
import { captureCrash } from 'lib/telemetry/crash';
import { redactMessage } from 'lib/telemetry/redact';
import { reportOperation } from 'lib/telemetry/report-operation';
import { HOT_KEY_CODES } from 'lib/telemetry/transaction-failure';

import {
  reportWrapMigrated,
  reportWrapMigrationFailed,
  WRAP_MIGRATION_STAGES,
  type WrapMigrationKey
} from './wrap-migration-report';

jest.mock('lib/telemetry/crash', () => ({ captureCrash: jest.fn() }));
jest.mock('lib/telemetry/report-operation', () => ({ reportOperation: jest.fn() }));

const KEYS: readonly WrapMigrationKey[] = ['vault_key', 'hot_key'];

const captured = jest.mocked(captureCrash);
const reported = jest.mocked(reportOperation);

/** The one report of the last failure: its error and the closed names it was sent with. */
function lastReport(): { error: Error; closedNames: ReadonlySet<string> } {
  expect(captured).toHaveBeenCalledTimes(1);
  const [error, source, options] = captured.mock.calls[0] ?? [];
  expect(source).toBe('manual');
  expect(options).toEqual({ initializeIfNeeded: true, level: 'warning', closedNames: expect.any(Set) });
  if (!(error instanceof Error) || options?.closedNames === undefined) throw new Error('No report');
  return { error, closedNames: options.closedNames };
}

function rejection(message: string, code?: string): Error {
  const error = new Error(message);
  if (code !== undefined) Reflect.set(error, 'code', code);
  return error;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('a key that moved to the current wrap format', () => {
  it('counts a vault key under its own event, with no crash report', () => {
    reportWrapMigrated('vault_key');

    expect(reported.mock.calls).toEqual([[{ operation: 'rewrap_vault_key', result: 'completed' }]]);
    expect(captured).not.toHaveBeenCalled();
  });

  it('counts the hot keys under their own event, with no crash report', () => {
    reportWrapMigrated('hot_key');

    expect(reported.mock.calls).toEqual([[{ operation: 'rewrap_hot_key', result: 'completed' }]]);
    expect(captured).not.toHaveBeenCalled();
  });
});

describe('a migration attempt that failed', () => {
  it('sends one errored event and one warning for a vault key the platform could not wrap again', () => {
    reportWrapMigrationFailed('vault_key', 'native_rewrap');

    expect(reported.mock.calls).toEqual([[{ operation: 'rewrap_vault_key', result: 'errored', errorKind: 'unknown' }]]);
    const { error } = lastReport();
    expect(error.name).toBe('WalletKeyWrapMigrationError');
    expect(error.message).toBe('Key wrap migration failed: vault_key; stage native_rewrap; hot key code none');
    expect(error.stack).toBeUndefined();
  });

  it('names the code of a native hot-key rejection and sends none of its text', () => {
    const cause = rejection('unwrap failed for alias miden_hot_key_0xabc123', 'UNWRAP_FAILED');

    reportWrapMigrationFailed('hot_key', 'native_rewrap', cause);

    expect(reported.mock.calls).toEqual([[{ operation: 'rewrap_hot_key', result: 'errored', errorKind: 'unknown' }]]);
    const { error } = lastReport();
    expect(error.message).toBe('Key wrap migration failed: hot_key; stage native_rewrap; hot key code UNWRAP_FAILED');
    expect(error.message).not.toContain('alias');
    expect(error.cause).toBeUndefined();
  });

  it.each([
    ['a code the plugins do not define', rejection('rejected', 'SOMETHING_NEW'), 'other'],
    ['a rejection with no code', rejection('rejected'), 'other'],
    ['no caught error', undefined, 'none']
  ])('sends a fixed word for %s', (_case, cause, expected) => {
    reportWrapMigrationFailed('hot_key', 'store_write', cause);

    expect(lastReport().error.message).toBe(
      `Key wrap migration failed: hot_key; stage store_write; hot key code ${expected}`
    );
  });

  it('never sends a hot-key code for a vault key failure', () => {
    reportWrapMigrationFailed('vault_key', 'store_write', rejection('quota', 'UNWRAP_FAILED'));

    expect(lastReport().error.message).toBe(
      'Key wrap migration failed: vault_key; stage store_write; hot key code none'
    );
  });

  it('gives the event the broad category of the caught error', () => {
    const cause = rejection('The operation timed out');
    cause.name = 'TimeoutError';

    reportWrapMigrationFailed('vault_key', 'store_write', cause);

    expect(reported.mock.calls).toEqual([[{ operation: 'rewrap_vault_key', result: 'errored', errorKind: 'timeout' }]]);
  });

  it('keeps every text it can send whole through the recovery-phrase scrubber', () => {
    const texts: string[] = [];
    let closedNames: ReadonlySet<string> = new Set();
    for (const stage of WRAP_MIGRATION_STAGES) {
      for (const cause of [undefined, rejection('x'), ...HOT_KEY_CODES.map(code => rejection('x', code))]) {
        for (const key of KEYS) {
          captured.mockClear();
          reportWrapMigrationFailed(key, stage, cause);
          const report = lastReport();
          texts.push(report.error.message);
          closedNames = report.closedNames;
        }
      }
    }

    expect(texts.length).toBeGreaterThan(WRAP_MIGRATION_STAGES.length * HOT_KEY_CODES.length);
    for (const text of texts) expect(redactMessage(text, englishWordlist, closedNames)).toBe(text);
  });

  it('does not throw when a reporter throws', () => {
    reported.mockImplementationOnce(() => {
      throw new Error('sink down');
    });
    captured.mockImplementationOnce(() => {
      throw new Error('client down');
    });

    expect(() => reportWrapMigrated('hot_key')).not.toThrow();
    expect(() => reportWrapMigrationFailed('hot_key', 'blob_read', rejection('x'))).not.toThrow();
  });
});
