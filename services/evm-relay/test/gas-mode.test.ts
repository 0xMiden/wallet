/**
 * @jest-environment node
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';

import {
  FEE_RECIPIENT,
  TEST_EXECUTOR,
  TEST_RELAYER_KEY,
  TEST_RPC_URL,
  TestSenders,
  chainEntry,
  relayConfigOf
} from './harness';
import { memoryDatabase } from './sqlite';
import { CONTROL_CACHE_MS } from '../src/admin/contract';
import { parseConfig, type GasMode } from '../src/config';
import { ControlCache } from '../src/control';
import { SettingsStore, configForMode, deductProblemOf, type GasModeSetting } from '../src/gas-mode';
import type { Env } from '../src/types';

/** The clock of `TestSenders.settingsStore`. */
const NOW_MS = 1_700_000_000_000;
const OPERATOR = 'operator@miden.team';
const DEDUCT: GasModeSetting = { mode: 'deduct', change: { by: OPERATOR, at: NOW_MS } };
const SPONSOR: GasModeSetting = { mode: 'sponsor', change: { by: OPERATOR, at: NOW_MS } };
const SERVICE_UNAVAILABLE = { status: 503, code: 'service_unavailable', message: 'The service is not available.' };

afterEach(() => {
  jest.restoreAllMocks();
});

describe('SettingsStore', () => {
  it('removes the value with null and keeps the change of the reset', () => {
    let now = NOW_MS;
    const settings = new SettingsStore(memoryDatabase(), () => now);
    expect(settings.setGasMode('deduct', OPERATOR, 'sponsor')).toEqual(DEDUCT);
    now += 1;
    settings.setGasMode(null, 'second@miden.team', 'sponsor');
    expect(settings.gasMode()).toEqual({ mode: null, change: { by: 'second@miden.team', at: NOW_MS + 1 } });
  });

  it('keeps the setting across a new store on the same storage, as after a restart', () => {
    const database = memoryDatabase();
    new SettingsStore(database, () => NOW_MS).setGasMode('deduct', OPERATOR, 'sponsor');
    expect(new SettingsStore(database, () => NOW_MS + 1).gasMode()).toEqual(DEDUCT);
  });
});

describe('ControlCache and the gas mode', () => {
  /** A cache with a clock that the test moves, and settings that hold `mode`. */
  function setup(mode: GasMode) {
    const clock = { now: NOW_MS };
    const senders = new TestSenders();
    senders.settingsStore.setGasMode(mode, OPERATOR, 'sponsor');
    return { clock, senders, settings: senders.settings, cache: new ControlCache(() => clock.now) };
  }

  it('reads the settings once in CONTROL_CACHE_MS, then again', async () => {
    const { clock, senders, settings, cache } = setup('deduct');
    await expect(cache.gasMode(settings)).resolves.toEqual(DEDUCT);
    senders.settingsStore.setGasMode('sponsor', OPERATOR, 'sponsor');
    clock.now += CONTROL_CACHE_MS - 1;
    await expect(cache.gasMode(settings)).resolves.toEqual(DEDUCT);
    expect(senders.settingsReads).toBe(1);
    clock.now += 1;
    await expect(cache.gasMode(settings)).resolves.toEqual(SPONSOR);
    expect(senders.settingsReads).toBe(2);
  });

  it('uses the last known value when a read fails, also an expired one', async () => {
    const warned = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { clock, senders, settings, cache } = setup('deduct');
    await cache.gasMode(settings);
    senders.settingsError = new Error('The Durable Object does not answer.');
    clock.now += 10 * CONTROL_CACHE_MS;
    // Never GAS_MODE: the dashboard value stays.
    await expect(cache.gasMode(settings)).resolves.toEqual(DEDUCT);
    expect(warned.mock.calls).toEqual([
      ['evm-relay: the gas mode setting could not be read; the last known value applies.']
    ]);
  });

  it('answers 503 with a fixed log line when a read fails and the isolate has no value', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { senders, settings, cache } = setup('deduct');
    senders.settingsError = new Error('The Durable Object does not answer.');
    await expect(cache.gasMode(settings)).rejects.toMatchObject(SERVICE_UNAVAILABLE);
    expect(logged.mock.calls).toEqual([['evm-relay: the gas mode setting could not be read.']]);
  });

  it('keeps a write that came during a read, since it is newer than the read', async () => {
    const { senders, settings, cache } = setup('deduct');
    // The read takes the stored value at once, and gives it after the write.
    const read = cache.gasMode(settings);
    cache.storeSettings({ gasMode: SPONSOR, rpc: [] });
    await expect(read).resolves.toEqual(DEDUCT);
    await expect(cache.gasMode(settings)).resolves.toEqual(SPONSOR);
    expect(senders.settingsReads).toBe(1);
  });
});

/** The env of a deployment that serves `chains`, with the relayer key and RELAY_CONFIG. */
function envOf(gasMode: GasMode, relayConfig: string, chains: readonly number[]): Env {
  const env: Env = {
    ALLOWED_ORIGINS: '[]',
    GAS_MODE: gasMode,
    RELAY_CONFIG: relayConfig,
    RELAYER_PRIVATE_KEY: TEST_RELAYER_KEY
  };
  for (const chainId of chains) Reflect.set(env, `RPC_URL_${chainId}`, TEST_RPC_URL);
  return env;
}

describe('the config of a gas mode', () => {
  it('names each served chain that has no native price, with no value of the config', () => {
    const problem = deductProblemOf(envOf('sponsor', relayConfigOf({ '8453': chainEntry() }), [8453, 999, 1000]));
    expect(problem).toBe(
      'The deploy config does not have the values that deduct mode needs: ' +
        'RELAY_CONFIG.chains.999.nativePrice is required when GAS_MODE is deduct. ' +
        'RELAY_CONFIG.chains.1000.nativePrice is required when GAS_MODE is deduct.'
    );
    expect(problem).not.toContain(FEE_RECIPIENT);
    expect(problem).not.toContain(TEST_RPC_URL);
  });

  it('parses the same variables with the rules of the other mode', () => {
    const noRecipient = envOf('sponsor', relayConfigOf({}, { feeRecipient: undefined }), [8453]);
    const deduct = configForMode(noRecipient, parseConfig(noRecipient), 'deduct');
    // In deduct mode a config without feeRecipient pays the fee to the relayer.
    expect(deduct).toMatchObject({ gasMode: 'deduct', feeRecipient: TEST_EXECUTOR });
    expect(deduct.chains.get(8453)?.feeRecipient).toBe(TEST_EXECUTOR);

    const other = envOf('deduct', relayConfigOf(), [8453]);
    expect(configForMode(other, parseConfig(other), 'sponsor').gasMode).toBe('sponsor');
  });

  it('fails closed with 503 and a fixed log line when the config cannot serve the mode', () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = envOf('sponsor', relayConfigOf(), [999]);
    expect(() => configForMode(env, parseConfig(env), 'deduct')).toThrow(expect.objectContaining(SERVICE_UNAVAILABLE));
    expect(logged.mock.calls).toEqual([
      ['evm-relay: the deploy config cannot serve the gas mode that the dashboard set.']
    ]);
  });
});
