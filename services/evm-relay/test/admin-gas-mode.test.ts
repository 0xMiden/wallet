/**
 * @jest-environment node
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';

import { ADMIN_NOW, OPERATOR_EMAIL, adminFixture, refusal, type AdminFixture } from './admin-fakes';
import { bodyOf, chainEntry, relayConfigOf } from './harness';
import { setGasMode } from '../src/admin/routes/gas-mode';
import { createOverview } from '../src/admin/routes/overview';
import type { GasMode } from '../src/config';

const CHANGE = { by: OPERATOR_EMAIL, at: ADMIN_NOW };
const EARLIER = { by: 'earlier@miden.team', at: ADMIN_NOW };
const NO_SETTING = { mode: null, change: null };
const AVAILABLE = { deductAvailable: true, deductProblem: null };
/** Base has a native price, so the config serves both modes. */
const CONFIG = relayConfigOf({ '8453': chainEntry() }, { feeRecipient: undefined });
/** Chain 999 has no native price, which deduct mode needs. */
const NO_DEDUCT_CHAINS = [8453, 999];
const DEDUCT_PROBLEM =
  'The deploy config does not have the values that deduct mode needs: ' +
  'RELAY_CONFIG.chains.999.nativePrice is required when GAS_MODE is deduct.';

function fixtureFor(deploy: GasMode, mode: GasMode | null, chains: readonly number[] = [8453]): AdminFixture {
  const path = '/admin/api/gas-mode';
  return adminFixture({ gasMode: deploy, chains, relayConfig: CONFIG, method: 'POST', path, body: { mode } });
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('POST /admin/api/gas-mode', () => {
  it.each<[GasMode, GasMode]>([
    ['sponsor', 'deduct'],
    ['deduct', 'sponsor']
  ])('sets %s over a %s deploy, records the operator and updates the cache', async (mode, deploy) => {
    const fixture = fixtureFor(deploy, mode);
    const response = await setGasMode(fixture.context);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    await expect(bodyOf(response)).resolves.toEqual({
      gasMode: { effective: mode, deploy, source: 'dashboard', change: CHANGE, ...AVAILABLE },
      logged: true
    });
    expect(fixture.senders.settingsStore.gasMode()).toEqual({ mode, change: CHANGE });
    // The public routes of this isolate see the change with no settings read.
    await expect(fixture.controls.gasMode(fixture.senders.settings)).resolves.toEqual({ mode, change: CHANGE });
    expect(fixture.senders.settingsReads).toBe(0);
  });

  it('removes the dashboard value with null, and keeps the change of the reset', async () => {
    const fixture = fixtureFor('sponsor', null);
    fixture.senders.settingsStore.setGasMode('deduct', EARLIER.by, 'sponsor');
    fixture.controls.storeSettings(fixture.senders.settingsStore.record());
    await expect(bodyOf(await setGasMode(fixture.context))).resolves.toEqual({
      gasMode: { effective: 'sponsor', deploy: 'sponsor', source: 'deploy', change: CHANGE, ...AVAILABLE },
      logged: true
    });
    const reset = { mode: null, change: CHANGE };
    expect(fixture.senders.settingsStore.gasMode()).toEqual(reset);
    await expect(fixture.controls.gasMode(fixture.senders.settings)).resolves.toEqual(reset);
  });

  it('refuses deduct when the config cannot serve it, names what is missing, and changes nothing', async () => {
    const fixture = fixtureFor('sponsor', 'deduct', NO_DEDUCT_CHAINS);
    await expect(refusal(setGasMode(fixture.context))).resolves.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: DEDUCT_PROBLEM
    });
    expect(fixture.senders.settingsStore.gasMode()).toEqual(NO_SETTING);
  });

  it('answers 503 with a fixed log line when the settings cannot store the value, and keeps the cache', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const fixture = fixtureFor('sponsor', 'deduct');
    fixture.controls.storeSettings({ gasMode: { mode: 'sponsor', change: EARLIER }, rpc: [] });
    fixture.senders.settingsWriteError = new Error('The Durable Object does not answer.');
    await expect(refusal(setGasMode(fixture.context))).resolves.toMatchObject({
      status: 503,
      code: 'service_unavailable',
      message: 'The service is not available.'
    });
    expect(logged.mock.calls).toEqual([['evm-relay: the gas mode setting could not be stored.']]);
    await expect(fixture.controls.gasMode(fixture.senders.settings)).resolves.toEqual({
      mode: 'sponsor',
      change: EARLIER
    });
  });
});

describe('the gas mode of GET /admin/api/overview', () => {
  it('shows a stored deduct value that the config cannot serve, with the problem', async () => {
    const fixture = adminFixture({ gasMode: 'sponsor', chains: NO_DEDUCT_CHAINS, relayConfig: CONFIG });
    fixture.senders.settingsStore.setGasMode('deduct', EARLIER.by, 'sponsor');
    // The chains do not answer, so each one is `unavailable`. Only the gas mode matters here.
    await expect(bodyOf(await createOverview(new Map())(fixture.context))).resolves.toMatchObject({
      mode: 'deduct',
      gasMode: {
        effective: 'deduct',
        deploy: 'sponsor',
        source: 'dashboard',
        change: EARLIER,
        deductAvailable: false,
        deductProblem: DEDUCT_PROBLEM
      }
    });
  });
});
