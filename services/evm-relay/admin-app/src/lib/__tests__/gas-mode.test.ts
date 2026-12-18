// The gas mode of the Worker: the strict reader (GasModeView of src/admin/contract.ts), the overview of a Worker with
// and without the field, the hold rule of a gas mode write, and the words. Run: yarn admin:test (in services/evm-relay).
import { describe, expect, test } from '@jest/globals';

import { gasModeBody, overviewBody } from '../__fixtures__/overview';
import { readGasModeResponse, readGasModeView, readOverview, ShapeError, type GasModeView } from '../api';
import { CONTROL_HOLD_MS, mergeGasMode } from '../control-merge';
import { gasModeOutage, modeSentence, modeText } from '../gas-mode';

const PROBLEM = 'The deploy config does not have the values that deduct mode needs: FEE_RECIPIENT is missing.';

function shapeError(read: () => unknown): boolean {
  try {
    read();
    return false;
  } catch (error) {
    return error instanceof ShapeError;
  }
}

describe('readGasModeView', () => {
  test('a mode from the deploy config', () => {
    expect(readGasModeView(gasModeBody())).toEqual({
      effective: 'deduct',
      deploy: 'deduct',
      source: 'deploy',
      change: null,
      deductAvailable: true,
      deductProblem: null
    });
  });

  test('a mode set here, with its change, and deduct not available', () => {
    const body = gasModeBody({
      effective: 'sponsor',
      deploy: 'sponsor',
      source: 'dashboard',
      change: { by: 'ops@miden.team', at: 1_800_000_000_000 },
      deductAvailable: false,
      deductProblem: PROBLEM
    });
    expect(readGasModeView(body)).toMatchObject({
      source: 'dashboard',
      change: { by: 'ops@miden.team', at: 1_800_000_000_000 },
      deductAvailable: false,
      deductProblem: PROBLEM
    });
  });

  test('fields that do not agree, or are missing, are a shape error', () => {
    const bad: Record<string, unknown>[] = [
      { effective: 'gasless' },
      { deploy: undefined },
      { source: 'file' },
      // A mode from the deploy config is the deploy value.
      { effective: 'sponsor', deploy: 'deduct', source: 'deploy' },
      // deductProblem is there exactly when deduct is not available.
      { deductAvailable: false, deductProblem: null },
      { deductAvailable: true, deductProblem: PROBLEM },
      { deductAvailable: 'false', deductProblem: PROBLEM },
      { deductAvailable: false, deductProblem: '' },
      { change: { by: '', at: 1 } },
      { change: { by: 'ops@miden.team', at: 1.5 } },
      { change: 'ops' }
    ];
    for (const patch of bad) expect(shapeError(() => readGasModeView(gasModeBody(patch)))).toBe(true);
    expect(shapeError(() => readGasModeView(null))).toBe(true);
  });

  test('the answer of POST /admin/api/gas-mode', () => {
    expect(readGasModeResponse({ gasMode: gasModeBody() }).effective).toBe('deduct');
    expect(shapeError(() => readGasModeResponse({ mode: 'deduct' }))).toBe(true);
  });
});

describe('the gas mode of the overview', () => {
  test('a Worker with no gasMode field (older than the setting): null, and the mode as it is', () => {
    const overview = readOverview(overviewBody());
    expect(overview.gasMode).toBeNull();
    expect(overview.mode).toBe('deduct');
  });

  test('a Worker with the field: the view, and `mode` must be the mode in effect', () => {
    const overview = readOverview(overviewBody({ gasMode: gasModeBody() }));
    expect(overview.gasMode?.source).toBe('deploy');
    expect(shapeError(() => readOverview(overviewBody({ mode: 'sponsor', gasMode: gasModeBody() })))).toBe(true);
    expect(shapeError(() => readOverview(overviewBody({ gasMode: { effective: 'deduct' } })))).toBe(true);
  });
});

describe('mergeGasMode', () => {
  const read = readGasModeView(gasModeBody());
  const written: GasModeView = {
    ...read,
    effective: 'sponsor',
    source: 'dashboard',
    change: { by: 'ops@miden.team', at: 1000 }
  };

  test('no write, or no gas mode in the read: the read', () => {
    expect(mergeGasMode(read, null, 0)).toBe(read);
    expect(mergeGasMode(null, { view: written, receivedAt: 0 }, 0)).toBeNull();
  });

  test('the write stays over a read with no later change, for CONTROL_HOLD_MS', () => {
    expect(mergeGasMode(read, { view: written, receivedAt: 0 }, CONTROL_HOLD_MS)).toBe(written);
    expect(mergeGasMode(read, { view: written, receivedAt: 0 }, CONTROL_HOLD_MS + 1)).toBe(read);
  });

  test('a read with a later change wins at once', () => {
    const later = { ...read, change: { by: 'other@miden.team', at: 2000 } };
    expect(mergeGasMode(later, { view: written, receivedAt: 0 }, 1)).toBe(later);
    const same = { ...read, change: { by: 'other@miden.team', at: 1000 } };
    expect(mergeGasMode(same, { view: written, receivedAt: 0 }, 1)).toBe(written);
  });
});

describe('the words of the gas mode', () => {
  test('names and sentences', () => {
    expect(modeText('deduct')).toBe('Deduct');
    expect(modeText('sponsor')).toBe('Sponsor');
    expect(modeText('gasless')).toBe('gasless');
    expect(modeSentence('sponsor')).toBe('The relayer pays the gas of each relay.');
    expect(modeSentence('deduct')).toBe('Each batch pays a fee to the relayer for its gas.');
  });

  test('the outage: deduct in effect while the deploy config cannot serve it', () => {
    expect(gasModeOutage(null)).toBeNull();
    expect(gasModeOutage(readGasModeView(gasModeBody()))).toBeNull();
    const sponsor = gasModeBody({
      effective: 'sponsor',
      deploy: 'sponsor',
      deductAvailable: false,
      deductProblem: PROBLEM
    });
    expect(gasModeOutage(readGasModeView(sponsor))).toBeNull();
    const down = gasModeBody({
      deploy: 'sponsor',
      source: 'dashboard',
      deductAvailable: false,
      deductProblem: PROBLEM
    });
    expect(gasModeOutage(readGasModeView(down))).toBe(
      'The Worker refuses every quote and relay: Deduct is set here, but the deploy config cannot serve it. ' +
        `${PROBLEM} Use Sponsor in Configuration, or deploy the missing values.`
    );
  });
});
