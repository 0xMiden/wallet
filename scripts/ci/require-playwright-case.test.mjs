import assert from 'node:assert/strict';
import test from 'node:test';

import { requirePlaywrightCase } from './require-playwright-case.mjs';

const required = { file: 'guardian-signature-scheme.spec.ts', title: 'switches to Falcon', projectName: '' };
const result = { projectName: '', expectedStatus: 'passed', status: 'expected', results: [{ status: 'passed' }] };
const spec = { ...required, ok: true, tests: [result] };
const report = specs => ({ suites: [{ specs: [], suites: [{ specs }] }] });

test('accepts one passed case from the exact project and file', () => {
  assert.doesNotThrow(() => requirePlaywrightCase(report([spec]), required));
});

test('rejects missing, skipped, failed, retried, duplicated and wrong-project cases', () => {
  for (const specs of [
    [],
    [{ ...spec, file: 'other.spec.ts' }],
    [{ ...spec, title: 'proof of a different journey' }],
    [{ ...spec, tests: [{ ...result, projectName: 'other' }] }],
    [{ ...spec, tests: [{ ...result, expectedStatus: 'skipped', results: [{ status: 'skipped' }] }] }],
    [{ ...spec, tests: [{ ...result, results: [] }] }],
    [{ ...spec, tests: [{ ...result, results: [{ status: 'failed' }] }] }],
    [{ ...spec, tests: [{ ...result, results: [{ status: 'failed' }, { status: 'passed' }] }] }],
    [spec, spec]
  ]) {
    assert.throws(() => requirePlaywrightCase(report(specs), required), /Required Playwright case/);
  }
});
