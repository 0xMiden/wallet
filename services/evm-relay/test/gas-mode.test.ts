/**
 * @jest-environment node
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';

import {
  FEE_RECIPIENT,
  TEST_EXECUTOR,
  TEST_RELAYER_KEY,
  TEST_RPC_URL,
  chainEntry,
  createHarness,
  relayConfigOf
} from './harness';
import { memoryDatabase } from './sqlite';
import { CONTROL_CACHE_MS } from '../src/admin/contract';
import type { AuditRecordPage } from '../src/audit';
import { parseConfig } from '../src/config';
import { ControlCache } from '../src/control';
import {
  SETTINGS_OBJECT_NAME,
  SettingsStore,
  configForMode,
  configInEffect,
  deductProblemOf,
  durableSettings,
  type GasModeSetting,
  type RpcWriteResult,
  type SettingsClient,
  type SettingsRecord
} from '../src/gas-mode';
import type { RelaySenderObject } from '../src/sender-object';
import type { Env, RequestContext } from '../src/types';

const NOW_MS = 1_700_000_000_000;
const OPERATOR = 'operator@miden.team';
const NO_SETTING: GasModeSetting = { mode: null, change: null };
const DEDUCT: GasModeSetting = { mode: 'deduct', change: { by: OPERATOR, at: NOW_MS } };
const SPONSOR: GasModeSetting = { mode: 'sponsor', change: { by: OPERATOR, at: NOW_MS } };
const SERVICE_UNAVAILABLE = { status: 503, code: 'service_unavailable', message: 'The service is not available.' };

afterEach(() => {
  jest.restoreAllMocks();
});

/** The settings record of a gas mode, with no RPC endpoint. */
function recordOf(gasMode: GasModeSetting): SettingsRecord {
  return { gasMode, rpc: [] };
}

/** Settings whose reads answer from a list, or wait until the test settles them. */
class ScriptedSettings implements SettingsClient {
  reads = 0;
  answer: GasModeSetting | Error = NO_SETTING;
  private readonly waiting: ((record: SettingsRecord) => void)[] = [];
  waitNext = false;

  async read(): Promise<SettingsRecord> {
    this.reads += 1;
    if (this.waitNext) {
      this.waitNext = false;
      return new Promise<SettingsRecord>(resolve => this.waiting.push(resolve));
    }
    if (this.answer instanceof Error) throw this.answer;
    return recordOf(this.answer);
  }

  async setGasMode(): Promise<SettingsRecord> {
    throw new Error('No write.');
  }

  async setRpc(): Promise<RpcWriteResult> {
    throw new Error('No write.');
  }

  async appendAudit(): Promise<void> {
    throw new Error('No write.');
  }

  async auditPage(): Promise<AuditRecordPage> {
    throw new Error('No read.');
  }

  settle(setting: GasModeSetting): void {
    for (const resolve of this.waiting.splice(0)) resolve(recordOf(setting));
  }
}

describe('SettingsStore', () => {
  function store(now = () => NOW_MS): SettingsStore {
    return new SettingsStore(memoryDatabase(), now);
  }

  it('has no gas mode and no change before the first write', () => {
    expect(store().gasMode()).toEqual(NO_SETTING);
  });

  it('stores each mode and the operator and the time of the change, and returns the setting after it', () => {
    let now = NOW_MS;
    const settings = store(() => now);
    expect(settings.setGasMode('deduct', OPERATOR, 'sponsor')).toEqual(DEDUCT);
    expect(settings.gasMode()).toEqual(DEDUCT);
    now += 5;
    const change = { by: 'second@miden.team', at: NOW_MS + 5 };
    expect(settings.setGasMode('sponsor', 'second@miden.team', 'sponsor')).toEqual({ mode: 'sponsor', change });
    expect(settings.gasMode()).toEqual({ mode: 'sponsor', change });
  });

  it('removes the value with null and keeps the change of the reset', () => {
    let now = NOW_MS;
    const settings = store(() => now);
    settings.setGasMode('deduct', OPERATOR, 'sponsor');
    now += 1;
    const reset = settings.setGasMode(null, 'second@miden.team', 'sponsor');
    expect(reset).toEqual({ mode: null, change: { by: 'second@miden.team', at: NOW_MS + 1 } });
    expect(settings.gasMode()).toEqual(reset);
  });

  it('records the same value again as a change', () => {
    let now = NOW_MS;
    const settings = store(() => now);
    settings.setGasMode('sponsor', OPERATOR, 'sponsor');
    now += 7;
    expect(settings.setGasMode('sponsor', OPERATOR, 'sponsor').change).toEqual({ by: OPERATOR, at: NOW_MS + 7 });
  });

  it('keeps the setting across a new store on the same storage, as after a restart', () => {
    const database = memoryDatabase();
    new SettingsStore(database, () => NOW_MS).setGasMode('deduct', OPERATOR, 'sponsor');
    expect(new SettingsStore(database, () => NOW_MS + 1).gasMode()).toEqual(DEDUCT);
  });

  it.each([
    ['an unknown mode', "INSERT INTO settings (key, value) VALUES ('gas_mode', 'free')"],
    ['a change that is not JSON', "INSERT INTO settings (key, value) VALUES ('gas_mode_change', 'x')"],
    ['a change without an operator', `INSERT INTO settings (key, value) VALUES ('gas_mode_change', '{"at":1}')`],
    [
      'a change with a time that is not an integer',
      `INSERT INTO settings (key, value) VALUES ('gas_mode_change', '{"by":"a","at":1.5}')`
    ]
  ])('throws on a stored value that is not valid: %s', (_name, statement) => {
    const database = memoryDatabase();
    const settings = new SettingsStore(database, () => NOW_MS);
    database.run(statement);
    expect(() => settings.gasMode()).toThrow();
  });
});

describe('ControlCache and the gas mode', () => {
  it('reads the settings once in CONTROL_CACHE_MS, then again', async () => {
    let now = NOW_MS;
    const cache = new ControlCache(() => now);
    const settings = new ScriptedSettings();
    settings.answer = DEDUCT;
    await expect(cache.gasMode(settings)).resolves.toEqual(DEDUCT);
    now += CONTROL_CACHE_MS - 1;
    settings.answer = SPONSOR;
    await expect(cache.gasMode(settings)).resolves.toEqual(DEDUCT);
    expect(settings.reads).toBe(1);
    now += 1;
    await expect(cache.gasMode(settings)).resolves.toEqual(SPONSOR);
    expect(settings.reads).toBe(2);
  });

  it('answers 503 with a fixed log line when a read fails and the isolate has no value', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const settings = new ScriptedSettings();
    settings.answer = new Error('The Durable Object does not answer.');
    await expect(new ControlCache(() => NOW_MS).gasMode(settings)).rejects.toMatchObject(SERVICE_UNAVAILABLE);
    expect(logged).toHaveBeenCalledWith('evm-relay: the gas mode setting could not be read.');
  });

  it('uses the last known value when a read fails, also an expired one', async () => {
    const warned = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    let now = NOW_MS;
    const cache = new ControlCache(() => now);
    const settings = new ScriptedSettings();
    settings.answer = DEDUCT;
    await cache.gasMode(settings);
    settings.answer = new Error('The Durable Object does not answer.');
    now += 10 * CONTROL_CACHE_MS;
    // Never GAS_MODE: the dashboard value stays.
    await expect(cache.gasMode(settings)).resolves.toEqual(DEDUCT);
    await expect(cache.freshGasMode(settings)).resolves.toEqual(DEDUCT);
    expect(warned).toHaveBeenCalledWith(
      'evm-relay: the gas mode setting could not be read; the last known value applies.'
    );
  });

  it('keeps a write that came during a read, since it is newer than the read', async () => {
    const cache = new ControlCache(() => NOW_MS);
    const settings = new ScriptedSettings();
    settings.waitNext = true;
    const read = cache.gasMode(settings);
    cache.storeSettings(recordOf(SPONSOR));
    settings.settle(DEDUCT);
    await expect(read).resolves.toEqual(DEDUCT);
    await expect(cache.gasMode(settings)).resolves.toEqual(SPONSOR);
    expect(settings.reads).toBe(1);
  });

  it('serves a stored value with no read, and a fresh read reads whatever the age', async () => {
    const cache = new ControlCache(() => NOW_MS);
    const settings = new ScriptedSettings();
    settings.answer = SPONSOR;
    cache.storeSettings(recordOf(DEDUCT));
    await expect(cache.gasMode(settings)).resolves.toEqual(DEDUCT);
    expect(settings.reads).toBe(0);
    await expect(cache.freshGasMode(settings)).resolves.toEqual(SPONSOR);
    await expect(cache.gasMode(settings)).resolves.toEqual(SPONSOR);
    expect(settings.reads).toBe(1);
  });

  it('keeps the gas mode apart from the controls of the chains', async () => {
    const cache = new ControlCache(() => NOW_MS);
    cache.store(8453, { paused: true, pausedChange: null, targets: null, targetsChange: null });
    const settings = new ScriptedSettings();
    await expect(cache.gasMode(settings)).resolves.toEqual(NO_SETTING);
    expect(settings.reads).toBe(1);
  });
});

/** The env of a deployment with the served chains, the relayer key and RELAY_CONFIG. */
function envOf(gasMode: string, relayConfig: string, chains: readonly number[], relayerKey = TEST_RELAYER_KEY): Env {
  const env: Env = {
    ALLOWED_ORIGINS: '[]',
    GAS_MODE: gasMode,
    RELAY_CONFIG: relayConfig,
    RELAYER_PRIVATE_KEY: relayerKey
  };
  for (const chainId of chains) Reflect.set(env, `RPC_URL_${chainId}`, TEST_RPC_URL);
  return env;
}

describe('deductProblemOf', () => {
  it('is null when every served chain passes the deduct rules', () => {
    // Base and Arbitrum One are in DEFAULT_NATIVE_PRICES; the fee goes to the relayer with no feeRecipient.
    expect(deductProblemOf(envOf('sponsor', relayConfigOf({}, { feeRecipient: undefined }), [8453, 42161]))).toBeNull();
    expect(deductProblemOf(envOf('sponsor', relayConfigOf({ '999': chainEntry() }), [999]))).toBeNull();
    expect(deductProblemOf(envOf('sponsor', relayConfigOf(), []))).toBeNull();
  });

  it('names each served chain that has no native price, with no value of the config', () => {
    const env = envOf('sponsor', relayConfigOf({ '8453': chainEntry() }), [8453, 999, 1000]);
    const problem = deductProblemOf(env);
    expect(problem).toBe(
      'The deploy config does not have the values that deduct mode needs: ' +
        'RELAY_CONFIG.chains.999.nativePrice is required when GAS_MODE is deduct. ' +
        'RELAY_CONFIG.chains.1000.nativePrice is required when GAS_MODE is deduct.'
    );
    expect(problem).not.toContain(FEE_RECIPIENT);
    expect(problem).not.toContain(TEST_RPC_URL);
  });

  it('names the fee recipient when the config has none and the relayer key is not valid', () => {
    const env = envOf('sponsor', relayConfigOf({}, { feeRecipient: undefined }), [8453], 'not-a-key');
    expect(deductProblemOf(env)).toBe(
      'The deploy config does not have the values that deduct mode needs: ' +
        'RELAY_CONFIG.feeRecipient is required when GAS_MODE is deduct.'
    );
  });
});

describe('configForMode and configInEffect', () => {
  it('gives the deploy config itself in the deploy mode', () => {
    const env = envOf('sponsor', relayConfigOf(), [8453]);
    const deploy = parseConfig(env);
    expect(configForMode(env, deploy, 'sponsor')).toBe(deploy);
  });

  it('parses the same variables with the rules of the other mode', () => {
    const env = envOf('sponsor', relayConfigOf({}, { feeRecipient: undefined }), [8453]);
    const deploy = parseConfig(env);
    expect(deploy.feeRecipient).toBeNull();
    const deduct = configForMode(env, deploy, 'deduct');
    // In deduct mode a config without feeRecipient pays the fee to the relayer.
    expect([deduct.gasMode, deduct.feeRecipient, deduct.chains.get(8453)?.feeRecipient]).toEqual([
      'deduct',
      TEST_EXECUTOR,
      TEST_EXECUTOR
    ]);
    expect(
      configForMode(
        envOf('deduct', relayConfigOf(), [8453]),
        parseConfig(envOf('deduct', relayConfigOf(), [8453])),
        'sponsor'
      )
    ).toMatchObject({
      gasMode: 'sponsor',
      feeRecipient: FEE_RECIPIENT
    });
  });

  it('fails closed with 503 and a fixed log line when the config cannot serve the mode', () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = envOf('sponsor', relayConfigOf(), [999]);
    expect(() => configForMode(env, parseConfig(env), 'deduct')).toThrow(expect.objectContaining(SERVICE_UNAVAILABLE));
    expect(logged).toHaveBeenCalledWith(
      'evm-relay: the deploy config cannot serve the gas mode that the dashboard set.'
    );
  });

  it('reads the setting once from the cache of the context', async () => {
    const harness = createHarness({ gasMode: 'sponsor', chains: [8453] });
    harness.senders.settingsStore.setGasMode('deduct', OPERATOR, 'sponsor');
    const context: RequestContext = {
      request: new Request('https://evm-relay.test/v1/chains'),
      env: harness.env,
      url: new URL('https://evm-relay.test/v1/chains'),
      reader: harness.reader,
      senders: harness.senders.directory,
      prices: harness.prices,
      controls: harness.controls,
      settings: harness.senders.settings
    };
    await expect(configInEffect(context)).resolves.toMatchObject({ gasMode: 'deduct' });
    await expect(configInEffect(context)).resolves.toMatchObject({ gasMode: 'deduct' });
    expect(harness.senders.settingsReads).toBe(1);
  });
});

/** A binding that records each name and has no object: each call of the settings fails. */
class RecordingNamespace implements DurableObjectNamespace<RelaySenderObject> {
  readonly names: string[] = [];
  newUniqueId(): never {
    throw new Error('Not used.');
  }
  idFromName(name: string): never {
    this.names.push(name);
    throw new Error('No object in the tests.');
  }
  idFromString(): never {
    throw new Error('Not used.');
  }
  get(): never {
    throw new Error('Not used.');
  }
  getByName(): never {
    throw new Error('Not used.');
  }
  jurisdiction(): never {
    throw new Error('Not used.');
  }
}

describe('durableSettings', () => {
  it('uses the instance named settings, which no chain id can be', async () => {
    expect(SETTINGS_OBJECT_NAME).toBe('settings');
    const namespace = new RecordingNamespace();
    const settings = durableSettings({ RELAY_SENDER: namespace });
    await expect(settings.read()).rejects.toThrow('No object in the tests.');
    await expect(settings.setGasMode('deduct', OPERATOR, 'sponsor')).rejects.toThrow('No object in the tests.');
    await expect(settings.setRpc({ chainId: 1, url: null, operator: OPERATOR, deployHost: null })).rejects.toThrow(
      'No object in the tests.'
    );
    await expect(
      settings.appendAudit({
        by: OPERATOR,
        chainId: null,
        action: 'gas_mode_set',
        before: null,
        after: null,
        details: []
      })
    ).rejects.toThrow('No object in the tests.');
    await expect(settings.auditPage({ limit: 1, before: null })).rejects.toThrow('No object in the tests.');
    expect(namespace.names).toEqual(['settings', 'settings', 'settings', 'settings', 'settings']);
  });

  it('fails each call, and not its construction, without the binding', async () => {
    const settings = durableSettings({});
    await expect(settings.read()).rejects.toMatchObject({ status: 503, code: 'service_unavailable' });
  });
});
