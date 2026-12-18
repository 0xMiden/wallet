/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { adminFixture, ADMIN_NOW, OPERATOR_EMAIL, type AdminFixture } from './admin-fakes';
import { bodyOf, chainEntry, relayConfigOf } from './harness';
import type { GasModeView } from '../src/admin/contract';
import { setGasMode } from '../src/admin/routes/gas-mode';
import { createOverview } from '../src/admin/routes/overview';
import type { GasMode } from '../src/config';
import { ApiError } from '../src/errors';

const PATH = '/admin/api/gas-mode';
const CHANGE = { by: OPERATOR_EMAIL, at: ADMIN_NOW };
const EARLIER = { by: 'earlier@miden.team', at: ADMIN_NOW };
/** Base only: in DEFAULT_NATIVE_PRICES, so the config serves both modes. */
const CONFIG = relayConfigOf({ '8453': chainEntry() }, { feeRecipient: undefined });
/** Chain 999 and chain 1000 are not in DEFAULT_NATIVE_PRICES and have no entry: no deduct mode. */
const NO_DEDUCT_CHAINS = [8453, 999, 1000];
const DEDUCT_PROBLEM =
  'The deploy config does not have the values that deduct mode needs: ' +
  'RELAY_CONFIG.chains.999.nativePrice is required when GAS_MODE is deduct. ' +
  'RELAY_CONFIG.chains.1000.nativePrice is required when GAS_MODE is deduct.';

function view(overrides: Partial<GasModeView> & Pick<GasModeView, 'effective' | 'deploy'>): GasModeView {
  return { source: 'deploy', change: null, deductAvailable: true, deductProblem: null, ...overrides };
}

function fixtureFor(deploy: GasMode, body: unknown, chains: readonly number[] = [8453]): AdminFixture {
  return adminFixture({ gasMode: deploy, chains, relayConfig: CONFIG, method: 'POST', path: PATH, body });
}

/** The ApiError of a write that the route refuses. */
async function refusal(fixture: AdminFixture): Promise<ApiError> {
  try {
    await setGasMode(fixture.context);
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('The route did not refuse the write.');
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('POST /admin/api/gas-mode', () => {
  it.each<[GasMode, GasMode]>([
    ['sponsor', 'deduct'],
    ['deduct', 'sponsor']
  ])('sets %s over a %s deploy, records the operator and updates the cache', async (mode, deploy) => {
    const fixture = fixtureFor(deploy, { mode });
    const response = await setGasMode(fixture.context);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    const gasMode = view({ effective: mode, deploy, source: 'dashboard', change: CHANGE });
    await expect(bodyOf(response)).resolves.toEqual({ gasMode, logged: true });
    expect(fixture.senders.settingsStore.gasMode()).toEqual({ mode, change: CHANGE });
    // The public routes of this isolate see the change with no settings read.
    await expect(fixture.controls.gasMode(fixture.senders.settings)).resolves.toEqual({ mode, change: CHANGE });
    expect(fixture.senders.settingsReads).toBe(0);
  });

  it('sets the deploy value as a dashboard value, which stays across a later deploy', async () => {
    const fixture = fixtureFor('deduct', { mode: 'deduct' });
    await expect(bodyOf(await setGasMode(fixture.context))).resolves.toEqual({
      gasMode: view({ effective: 'deduct', deploy: 'deduct', source: 'dashboard', change: CHANGE }),
      logged: true
    });
  });

  it('removes the dashboard value with null, and keeps the change of the reset', async () => {
    const fixture = fixtureFor('sponsor', { mode: null });
    fixture.senders.settingsStore.setGasMode('deduct', EARLIER.by, 'sponsor');
    fixture.controls.storeSettings(fixture.senders.settingsStore.record());
    await expect(bodyOf(await setGasMode(fixture.context))).resolves.toEqual({
      gasMode: view({ effective: 'sponsor', deploy: 'sponsor', source: 'deploy', change: CHANGE }),
      logged: true
    });
    expect(fixture.senders.settingsStore.gasMode()).toEqual({ mode: null, change: CHANGE });
    await expect(fixture.controls.gasMode(fixture.senders.settings)).resolves.toEqual({ mode: null, change: CHANGE });
  });

  it('refuses deduct when the config cannot serve it, names what is missing, and changes nothing', async () => {
    const fixture = fixtureFor('sponsor', { mode: 'deduct' }, NO_DEDUCT_CHAINS);
    const error = await refusal(fixture);
    expect([error.status, error.code, error.message]).toEqual([400, 'invalid_request', DEDUCT_PROBLEM]);
    expect(fixture.senders.settingsStore.gasMode()).toEqual({ mode: null, change: null });
  });

  it('accepts sponsor and a reset when the config cannot serve deduct, and reports the problem', async () => {
    const fixture = fixtureFor('sponsor', { mode: 'sponsor' }, NO_DEDUCT_CHAINS);
    await expect(bodyOf(await setGasMode(fixture.context))).resolves.toEqual({
      gasMode: view({
        effective: 'sponsor',
        deploy: 'sponsor',
        source: 'dashboard',
        change: CHANGE,
        deductAvailable: false,
        deductProblem: DEDUCT_PROBLEM
      }),
      logged: true
    });
    const reset = fixtureFor('sponsor', { mode: null }, NO_DEDUCT_CHAINS);
    expect((await setGasMode(reset.context)).status).toBe(200);
  });

  it.each<[string, unknown, string]>([
    ['an unknown field', { mode: 'deduct', chainId: 8453 }, 'body.chainId is not a known field.'],
    ['no mode', {}, 'body.mode is missing.'],
    ['an unknown mode', { mode: 'free' }, 'mode must be "sponsor", "deduct" or null.'],
    ['a mode in upper case', { mode: 'Deduct' }, 'mode must be "sponsor", "deduct" or null.'],
    ['a mode that is a boolean', { mode: false }, 'mode must be "sponsor", "deduct" or null.'],
    ['an array body', [], 'The request body must be a JSON object.']
  ])('refuses %s and changes nothing', async (_name, body, message) => {
    const fixture = fixtureFor('sponsor', body);
    const error = await refusal(fixture);
    expect([error.status, error.code, error.message]).toEqual([400, 'invalid_request', message]);
    expect(fixture.senders.settingsStore.gasMode()).toEqual({ mode: null, change: null });
  });

  it('answers 503 with a fixed log line when the settings cannot store the value, and keeps the cache', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const fixture = fixtureFor('sponsor', { mode: 'deduct' });
    fixture.senders.settingsWriteError = new Error('The Durable Object does not answer.');
    const error = await refusal(fixture);
    expect([error.status, error.code, error.message]).toEqual([
      503,
      'service_unavailable',
      'The service is not available.'
    ]);
    expect(logged).toHaveBeenCalledWith('evm-relay: the gas mode setting could not be stored.');
    await expect(fixture.controls.gasMode(fixture.senders.settings)).resolves.toEqual({ mode: null, change: null });
  });
});

describe('the gas mode of GET /admin/api/overview', () => {
  /** The overview of a fixture. The chains do not answer, so each one is `unavailable`; only the gas mode matters. */
  async function overviewOf(fixture: AdminFixture): Promise<Record<string, unknown>> {
    const response = await createOverview(new Map())(fixture.context);
    expect(response.status).toBe(200);
    return bodyOf(response);
  }

  function overviewFixture(deploy: GasMode, chains: readonly number[] = [8453]): AdminFixture {
    return adminFixture({ gasMode: deploy, chains, relayConfig: CONFIG });
  }

  it.each<[string, GasMode, GasMode | null, GasModeView]>([
    ['deploy sponsor, no value', 'sponsor', null, view({ effective: 'sponsor', deploy: 'sponsor' })],
    ['deploy deduct, no value', 'deduct', null, view({ effective: 'deduct', deploy: 'deduct' })],
    [
      'deploy sponsor, dashboard deduct',
      'sponsor',
      'deduct',
      view({ effective: 'deduct', deploy: 'sponsor', source: 'dashboard', change: EARLIER })
    ],
    [
      'deploy deduct, dashboard sponsor',
      'deduct',
      'sponsor',
      view({ effective: 'sponsor', deploy: 'deduct', source: 'dashboard', change: EARLIER })
    ]
  ])('gives %s, with `mode` as the mode in effect', async (_name, deploy, dashboard, expected) => {
    const fixture = overviewFixture(deploy);
    if (dashboard !== null) fixture.senders.settingsStore.setGasMode(dashboard, EARLIER.by, deploy);
    const body = await overviewOf(fixture);
    expect(body.gasMode).toEqual(expected);
    expect(body.mode).toBe(expected.effective);
  });

  it('gives the deploy source and the change of the reset after a reset', async () => {
    const fixture = overviewFixture('deduct');
    fixture.senders.settingsStore.setGasMode('sponsor', EARLIER.by, 'deduct');
    fixture.senders.settingsStore.setGasMode(null, OPERATOR_EMAIL, 'deduct');
    const body = await overviewOf(fixture);
    expect(body.gasMode).toEqual(view({ effective: 'deduct', deploy: 'deduct', change: CHANGE }));
  });

  it('reports the problem when the config cannot serve deduct', async () => {
    const body = await overviewOf(overviewFixture('sponsor', NO_DEDUCT_CHAINS));
    expect(body.gasMode).toEqual(
      view({ effective: 'sponsor', deploy: 'sponsor', deductAvailable: false, deductProblem: DEDUCT_PROBLEM })
    );
  });

  it('shows a stored deduct value that the config cannot serve, with the problem', async () => {
    const fixture = overviewFixture('sponsor', NO_DEDUCT_CHAINS);
    fixture.senders.settingsStore.setGasMode('deduct', EARLIER.by, 'sponsor');
    const body = await overviewOf(fixture);
    expect(body.mode).toBe('deduct');
    expect(body.gasMode).toEqual(
      view({
        effective: 'deduct',
        deploy: 'sponsor',
        source: 'dashboard',
        change: EARLIER,
        deductAvailable: false,
        deductProblem: DEDUCT_PROBLEM
      })
    );
  });

  it('reads the settings and not the cache, and updates the cache', async () => {
    const fixture = overviewFixture('sponsor');
    fixture.controls.storeSettings({ gasMode: { mode: null, change: null }, rpc: [] });
    fixture.senders.settingsStore.setGasMode('deduct', EARLIER.by, 'sponsor');
    const body = await overviewOf(fixture);
    expect(body.mode).toBe('deduct');
    expect(fixture.senders.settingsReads).toBe(1);
    await expect(fixture.controls.gasMode(fixture.senders.settings)).resolves.toEqual({
      mode: 'deduct',
      change: EARLIER
    });
    expect(fixture.senders.settingsReads).toBe(1);
  });

  it('uses the last value of the isolate when the read fails', async () => {
    const fixture = overviewFixture('sponsor');
    fixture.controls.storeSettings({ gasMode: { mode: 'deduct', change: EARLIER }, rpc: [] });
    fixture.senders.settingsError = new Error('The Durable Object does not answer.');
    const body = await overviewOf(fixture);
    expect(body.gasMode).toEqual(
      view({ effective: 'deduct', deploy: 'sponsor', source: 'dashboard', change: EARLIER })
    );
  });

  it('answers 503 when the read fails and the isolate has no value, never the deploy value', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const fixture = overviewFixture('sponsor');
    fixture.senders.settingsError = new Error('The Durable Object does not answer.');
    await expect(createOverview(new Map())(fixture.context)).rejects.toMatchObject({
      status: 503,
      code: 'service_unavailable'
    });
  });
});
