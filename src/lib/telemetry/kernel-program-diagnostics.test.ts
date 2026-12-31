import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  annotateKernelProgram,
  isKernelProgramOffscreenMethod,
  KERNEL_PROGRAM_EVENTS,
  KERNEL_PROGRAM_OFFSCREEN_METHODS,
  KERNEL_PROGRAM_SUBCAUSES,
  KERNEL_PROGRAM_TEXT_SHAPES,
  KERNEL_PROGRAM_UNKNOWN_REASONS,
  snapshotKernelProgram,
  validateKernelProgramDiagnostics
} from './kernel-program-diagnostics';

describe('kernel-program-diagnostics', () => {
  it('stays a pure leaf with no SDK imports and without shadowed subcauses', () => {
    const source = readFileSync(join(__dirname, 'kernel-program-diagnostics.ts'), 'utf8');
    expect(source).not.toContain('lib/miden/sdk/');
    expect(source).not.toContain(' as KernelProgramEvent');
    expect(source).not.toContain(' as readonly string[]');
    for (const removed of ['event_vault_witness', 'event_signature_failed', 'event_summary_mismatch']) {
      expect(KERNEL_PROGRAM_SUBCAUSES).not.toContain(removed);
    }
    expect(typeof annotateKernelProgram).toBe('function');
    expect(typeof snapshotKernelProgram).toBe('function');
  });

  it('enforces strict closed-enum and cross-field validation invariants', () => {
    const eventSubcauses = KERNEL_PROGRAM_SUBCAUSES.filter(subcause => subcause.startsWith('event_'));
    const nonEventSubcauses = KERNEL_PROGRAM_SUBCAUSES.filter(subcause => !subcause.startsWith('event_'));
    expect(eventSubcauses.length).toBeGreaterThan(0);
    expect(nonEventSubcauses.length).toBeGreaterThan(0);

    for (const subcause of nonEventSubcauses) {
      expect(validateKernelProgramDiagnostics({ kernelProgramSubcause: subcause, kernelProgramEvent: 'none' })).toEqual(
        { kernelProgramSubcause: subcause, kernelProgramEvent: 'none' }
      );
      expect(
        validateKernelProgramDiagnostics({ kernelProgramSubcause: subcause, kernelProgramEvent: 'signer_request' })
      ).toBeUndefined();
      expect(
        validateKernelProgramDiagnostics({ kernelProgramSubcause: subcause, kernelProgramEvent: 'unavailable' })
      ).toBeUndefined();
    }

    for (const subcause of eventSubcauses) {
      expect(
        validateKernelProgramDiagnostics({ kernelProgramSubcause: subcause, kernelProgramEvent: 'none' })
      ).toBeUndefined();
      for (const event of KERNEL_PROGRAM_EVENTS.filter(item => item !== 'none')) {
        expect(
          validateKernelProgramDiagnostics({ kernelProgramSubcause: subcause, kernelProgramEvent: event })
        ).toEqual({ kernelProgramSubcause: subcause, kernelProgramEvent: event });
      }
    }

    expect(validateKernelProgramDiagnostics(null)).toBeUndefined();
    expect(validateKernelProgramDiagnostics([])).toBeUndefined();
    expect(
      validateKernelProgramDiagnostics({
        kernelProgramSubcause: 'divide_by_zero',
        kernelProgramEvent: 'none',
        extra: 'nope'
      })
    ).toBeUndefined();

    const getterObject = { kernelProgramEvent: 'none' };
    Object.defineProperty(getterObject, 'kernelProgramSubcause', {
      enumerable: true,
      get: () => 'divide_by_zero'
    });
    expect(validateKernelProgramDiagnostics(getterObject)).toBeUndefined();

    const inherited = Object.assign(Object.create({ kernelProgramSubcause: 'divide_by_zero' }), {
      kernelProgramEvent: 'none'
    });
    expect(validateKernelProgramDiagnostics(inherited)).toBeUndefined();

    for (const reason of KERNEL_PROGRAM_UNKNOWN_REASONS) {
      expect(
        validateKernelProgramDiagnostics({
          kernelProgramSubcause: 'unknown',
          kernelProgramEvent: 'none',
          kernelProgramUnknownReason: reason
        })
      ).toEqual({
        kernelProgramSubcause: 'unknown',
        kernelProgramEvent: 'none',
        kernelProgramUnknownReason: reason
      });
    }
    expect(
      validateKernelProgramDiagnostics({
        kernelProgramSubcause: 'divide_by_zero',
        kernelProgramEvent: 'none',
        kernelProgramUnknownReason: 'unmatched_text'
      })
    ).toBeUndefined();
    expect(
      validateKernelProgramDiagnostics({
        kernelProgramSubcause: 'unknown',
        kernelProgramEvent: 'signer_request',
        kernelProgramUnknownReason: 'unmatched_text'
      })
    ).toBeUndefined();
    expect(
      validateKernelProgramDiagnostics({
        kernelProgramSubcause: 'unknown',
        kernelProgramEvent: 'none',
        kernelProgramUnknownReason: undefined
      })
    ).toBeUndefined();
    expect(
      validateKernelProgramDiagnostics({
        kernelProgramSubcause: 'unknown',
        kernelProgramEvent: 'none',
        kernelProgramUnknownReason: 'bogus'
      })
    ).toBeUndefined();
    const unknownGetter = { kernelProgramSubcause: 'unknown', kernelProgramEvent: 'none' };
    Object.defineProperty(unknownGetter, 'kernelProgramUnknownReason', {
      enumerable: true,
      get: () => 'unmatched_text'
    });
    expect(validateKernelProgramDiagnostics(unknownGetter)).toBeUndefined();

    for (const shape of KERNEL_PROGRAM_TEXT_SHAPES) {
      expect(
        validateKernelProgramDiagnostics({
          kernelProgramSubcause: 'unknown',
          kernelProgramEvent: 'none',
          kernelProgramUnknownReason: 'unmatched_text',
          kernelProgramTextShape: shape
        })
      ).toEqual({
        kernelProgramSubcause: 'unknown',
        kernelProgramEvent: 'none',
        kernelProgramUnknownReason: 'unmatched_text',
        kernelProgramTextShape: shape
      });
    }
    for (const badReason of KERNEL_PROGRAM_UNKNOWN_REASONS.filter(reason => reason !== 'unmatched_text')) {
      expect(
        validateKernelProgramDiagnostics({
          kernelProgramSubcause: 'unknown',
          kernelProgramEvent: 'none',
          kernelProgramUnknownReason: badReason,
          kernelProgramTextShape: 'plain_other'
        })
      ).toBeUndefined();
    }
    expect(
      validateKernelProgramDiagnostics({
        kernelProgramSubcause: 'divide_by_zero',
        kernelProgramEvent: 'none',
        kernelProgramUnknownReason: 'unmatched_text',
        kernelProgramTextShape: 'plain_other'
      })
    ).toBeUndefined();
    expect(
      validateKernelProgramDiagnostics({
        kernelProgramSubcause: 'unknown',
        kernelProgramEvent: 'signer_request',
        kernelProgramUnknownReason: 'unmatched_text',
        kernelProgramTextShape: 'plain_other'
      })
    ).toBeUndefined();
    expect(
      validateKernelProgramDiagnostics({
        kernelProgramSubcause: 'unknown',
        kernelProgramEvent: 'none',
        kernelProgramUnknownReason: 'unmatched_text',
        kernelProgramTextShape: undefined
      })
    ).toBeUndefined();
    expect(
      validateKernelProgramDiagnostics({
        kernelProgramSubcause: 'unknown',
        kernelProgramEvent: 'none',
        kernelProgramUnknownReason: 'unmatched_text',
        kernelProgramTextShape: 'bogus'
      })
    ).toBeUndefined();
    expect(
      validateKernelProgramDiagnostics({
        kernelProgramSubcause: 'unknown',
        kernelProgramEvent: 'none',
        kernelProgramUnknownReason: 'unmatched_text',
        kernelProgramTextShape: 'plain_other',
        extra: 'nope'
      })
    ).toBeUndefined();
    const shapeGetter = {
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason: 'unmatched_text'
    };
    Object.defineProperty(shapeGetter, 'kernelProgramTextShape', {
      enumerable: true,
      get: () => 'plain_other'
    });
    expect(validateKernelProgramDiagnostics(shapeGetter)).toBeUndefined();
  });

  it('recognizes only the real transaction-execution offscreen methods and stores root-only values', () => {
    for (const method of KERNEL_PROGRAM_OFFSCREEN_METHODS) {
      expect(isKernelProgramOffscreenMethod(method)).toBe(true);
    }
    for (const method of ['getAccount', 'syncState', 'dryRunTransaction', 'buildPswapConsumeRequest', undefined, 42]) {
      expect(isKernelProgramOffscreenMethod(method)).toBe(false);
    }

    const root = new Error('kernel error');
    annotateKernelProgram(root, { kernelProgramSubcause: 'cycle_limit', kernelProgramEvent: 'none' });
    expect(snapshotKernelProgram(root)).toEqual({ kernelProgramSubcause: 'cycle_limit', kernelProgramEvent: 'none' });
    expect(snapshotKernelProgram(new Error('wrapper', { cause: root }))).toBeUndefined();
    annotateKernelProgram(root, { kernelProgramSubcause: 'cycle_limit', kernelProgramEvent: 'signer_request' });
    expect(snapshotKernelProgram(root)).toBeUndefined();
  });
});
