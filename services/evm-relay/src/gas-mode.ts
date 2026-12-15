// The gas mode of the Worker at run time. GAS_MODE is the deploy value. An operator can set a value from the dashboard
// in its place (src/admin/routes/gas-mode.ts); the gas mode in effect is that value when one is set, else GAS_MODE. One
// value applies to every chain.
//
// Storage: one reserved instance of the Sender Durable Object class, named SETTINGS_OBJECT_NAME. A Sender instance is
// named by a decimal chain id, so this name is never a chain. The instance keeps only the global settings, in a table
// of its own (SettingsStore); it never takes a relay. So the setting needs no new binding, no new class and no
// migration, and it lasts across deploys, as the chain controls do.
//
// Each isolate keeps the setting for CONTROL_CACHE_MS in its ControlCache (control.ts), with the failure rules of a
// chain control. Each public route that depends on the gas mode reads it once, at its start, with `configInEffect`, and
// uses that one config for the whole request.
import type { GasModeChange } from './admin/contract';
import {
  ConfigError,
  parseConfigFor,
  parseRelayConfig,
  routeConfig,
  servedChainIds,
  type GasMode,
  type RelayConfig
} from './config';
import { ApiError, notConfigured } from './errors';
import { isRecord } from './http';
import { relayerAddress } from './secrets';
import type { SqlDatabase } from './sender';
import type { Env, RequestContext } from './types';

/** The name of the Durable Object instance that keeps the global settings. A chain id is decimal, so it is never this. */
export const SETTINGS_OBJECT_NAME = 'settings';

/** The gas mode that an operator set, as the settings instance stores it. */
export interface GasModeSetting {
  /** Null: no dashboard value, so GAS_MODE applies. */
  mode: GasMode | null;
  /** The last change from the dashboard, a reset included. Null when no operator changed the gas mode. */
  change: GasModeChange | null;
}

/** The access of the routes to the global settings. */
export interface SettingsClient {
  gasMode(): Promise<GasModeSetting>;
  /** Set the gas mode, or remove it with null. Record the operator and the time. Return the setting after the change. */
  setGasMode(mode: GasMode | null, operator: string): Promise<GasModeSetting>;
}

const SETTINGS_SCHEMA = 'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)';
/** The keys of the `settings` table. An absent `gas_mode` is no dashboard value; an absent change is no change. */
const GAS_MODE_KEY = 'gas_mode';
const GAS_MODE_CHANGE_KEY = 'gas_mode_change';

function corrupt(): Error {
  return new Error('The stored setting has a bad value.');
}

function storedMode(value: string | null): GasMode | null {
  switch (value) {
    case null:
      return null;
    case 'sponsor':
    case 'deduct':
      return value;
    default:
      throw corrupt();
  }
}

function storedChange(value: string | null): GasModeChange | null {
  if (value === null) return null;
  const parsed: unknown = JSON.parse(value);
  if (!isRecord(parsed) || typeof parsed.by !== 'string') throw corrupt();
  const { at } = parsed;
  if (typeof at !== 'number' || !Number.isSafeInteger(at)) throw corrupt();
  return { by: parsed.by, at };
}

/** The global settings in the SQLite storage of the settings instance. The tests give node:sqlite. */
export class SettingsStore {
  constructor(
    private readonly sql: SqlDatabase,
    private readonly now: () => number
  ) {
    sql.run(SETTINGS_SCHEMA);
  }

  gasMode(): GasModeSetting {
    return { mode: storedMode(this.value(GAS_MODE_KEY)), change: storedChange(this.value(GAS_MODE_CHANGE_KEY)) };
  }

  /** Set or remove the value and record the change in one transaction. The same value again is a change too. */
  setGasMode(mode: GasMode | null, operator: string): GasModeSetting {
    const change: GasModeChange = { by: operator, at: this.now() };
    this.sql.transaction(() => {
      if (mode === null) this.sql.run('DELETE FROM settings WHERE key = ?', GAS_MODE_KEY);
      else this.set(GAS_MODE_KEY, mode);
      this.set(GAS_MODE_CHANGE_KEY, JSON.stringify(change));
    });
    return this.gasMode();
  }

  private value(key: string): string | null {
    const [row] = this.sql.run('SELECT value FROM settings WHERE key = ?', key);
    if (row === undefined) return null;
    if (typeof row.value !== 'string') throw corrupt();
    return row.value;
  }

  private set(key: string, value: string): void {
    this.sql.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      key,
      value
    );
  }
}

/** The settings of the Durable Object binding: the instance SETTINGS_OBJECT_NAME. A missing binding fails each call. */
export function durableSettings(env: Env): SettingsClient {
  const stub = () => {
    const namespace = env.RELAY_SENDER;
    if (namespace === undefined) throw notConfigured();
    return namespace.get(namespace.idFromName(SETTINGS_OBJECT_NAME));
  };
  return {
    gasMode: async () => stub().gasModeSetting(),
    setGasMode: async (mode, operator) => stub().setGasModeSetting(mode, operator)
  };
}

/**
 * Null when RELAY_CONFIG passes the `deduct` rules of `parseRelayConfig` on every served chain. Else a sentence that
 * names each missing setting with its chain id, from the messages of the parser, which never hold a value. The parse
 * runs once with no chain (for the shared values) and once for each served chain, so every chain that lacks a value is
 * named.
 */
export function deductProblemOf(env: Env): string | null {
  const relayer = relayerAddress(env);
  const problems = new Set<string>();
  const parses: number[][] = [[], ...servedChainIds(env).map(chainId => [chainId])];
  for (const chainIds of parses) {
    try {
      parseRelayConfig(env.RELAY_CONFIG, 'deduct', chainIds, relayer);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      problems.add(error.message);
    }
  }
  if (problems.size === 0) return null;
  return `The deploy config does not have the values that deduct mode needs: ${[...problems].join(' ')}`;
}

/**
 * The config of the Worker in the gas mode `mode`: `deploy` itself for the deploy mode, else the same variables
 * parsed with the rules of `mode`. When the variables do not pass the rules of `mode` (a dashboard value of `deduct`
 * after a deploy that removed a value that `deduct` needs), answer `503 service_unavailable`: the Worker never relays
 * in a mode that its config cannot serve, and never uses GAS_MODE in place of the dashboard value.
 */
export function configForMode(env: Env, deploy: RelayConfig, mode: GasMode): RelayConfig {
  if (mode === deploy.gasMode) return deploy;
  try {
    return parseConfigFor(env, mode);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    // A fixed text only: no value of the config.
    console.error('evm-relay: the deploy config cannot serve the gas mode that the dashboard set.');
    throw new ApiError(503, 'service_unavailable', 'The service is not available.');
  }
}

/**
 * The config of a public request in the gas mode in effect: the dashboard value when one is set, else GAS_MODE. A
 * route calls it once and uses its `gasMode`, `feeRecipient` and chains for the whole request. One settings read at
 * most, from the cache of the isolate (`ControlCache.gasMode`).
 */
export async function configInEffect(context: RequestContext): Promise<RelayConfig> {
  const deploy = routeConfig(context.env);
  const setting = await context.controls.gasMode(context.settings);
  return configForMode(context.env, deploy, setting.mode ?? deploy.gasMode);
}
