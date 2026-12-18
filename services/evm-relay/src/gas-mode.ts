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
//
// The same instance keeps the RPC endpoints that an operator set (rpc-settings.ts) and the change log (audit.ts). One
// read (`SettingsStore.record`) gives the gas mode and the endpoints together, so a request makes one Durable Object
// call at most for both. A gas mode write and an endpoint write record their change log entry in the same storage
// transaction as the change.
import { MAX_DASHBOARD_RPC, type GasModeChange } from './admin/contract';
import {
  AUDIT_SCHEMA,
  insertAuditEntry,
  readAuditPage,
  type AuditInput,
  type AuditQuery,
  type AuditRecordPage
} from './audit';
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
import { NOT_SERVED, rpcHostOf, type RpcSetting } from './rpc-settings';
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

/** Every global setting, from one read: the gas mode and the RPC endpoints that operators set. */
export interface SettingsRecord {
  gasMode: GasModeSetting;
  /** The dashboard endpoints, in chain id order, removed ones included (they keep their change). */
  rpc: RpcSetting[];
}

/** A write of the endpoint of one chain. `url: null` removes the dashboard endpoint. */
export interface RpcWrite {
  chainId: number;
  url: string | null;
  /** The verified email of the operator's session. */
  operator: string;
  /** The host of the secret `RPC_URL_<chainId>`, or null when the chain has no secret. For the change log only. */
  deployHost: string | null;
}

/**
 * The outcome of an endpoint write. `not_found`: a removal of an endpoint that is not set. `limit`: a new endpoint
 * past MAX_DASHBOARD_RPC. Neither changes anything.
 */
export type RpcWriteResult = { status: 'ok'; record: SettingsRecord } | { status: 'not_found' } | { status: 'limit' };

/** The access of the routes to the global settings. */
export interface SettingsClient {
  /** The gas mode and the RPC endpoints, in one call. */
  read(): Promise<SettingsRecord>;
  /**
   * Set the gas mode, or remove it with null. Record the operator and the time, and write the change log entry in the
   * same transaction. `deploy` is GAS_MODE, for the text of the entry. Return the settings after the change.
   */
  setGasMode(mode: GasMode | null, operator: string, deploy: GasMode): Promise<SettingsRecord>;
  /** Set or remove the endpoint of a chain, with its change log entry in the same transaction. */
  setRpc(write: RpcWrite): Promise<RpcWriteResult>;
  /** Append an entry of a change that another instance holds (a chain control, a rebalance). */
  appendAudit(entry: AuditInput): Promise<void>;
  /** One page of the change log, newest first. */
  auditPage(query: AuditQuery): Promise<AuditRecordPage>;
}

const SETTINGS_SCHEMA = 'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)';
// One row per chain whose endpoint an operator changed. `url` is null after a removal; the row keeps the change.
const RPC_SCHEMA = `CREATE TABLE IF NOT EXISTS rpc_endpoints (
  chain_id INTEGER PRIMARY KEY,
  url TEXT,
  change_by TEXT NOT NULL,
  change_at INTEGER NOT NULL
)`;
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

/** The text of a gas mode in the change log. Null (no dashboard value) is the deploy value. */
function gasModeText(mode: GasMode | null, deploy: GasMode): string {
  return mode ?? `${deploy} (deploy config)`;
}

function storedRpc(row: Record<string, unknown>): RpcSetting {
  const { chain_id: chainId, url, change_by: by, change_at: at } = row;
  const validId = typeof chainId === 'number' && Number.isSafeInteger(chainId) && chainId > 0;
  const validChange = typeof by === 'string' && typeof at === 'number' && Number.isSafeInteger(at);
  if (!validId || !validChange || (url !== null && typeof url !== 'string')) throw corrupt();
  return { chainId, url, change: { by, at } };
}

/** The global settings in the SQLite storage of the settings instance. The tests give node:sqlite. */
export class SettingsStore {
  constructor(
    private readonly sql: SqlDatabase,
    private readonly now: () => number
  ) {
    sql.run(SETTINGS_SCHEMA);
    sql.run(RPC_SCHEMA);
    sql.run(AUDIT_SCHEMA);
  }

  gasMode(): GasModeSetting {
    return { mode: storedMode(this.value(GAS_MODE_KEY)), change: storedChange(this.value(GAS_MODE_CHANGE_KEY)) };
  }

  /** The dashboard endpoints in chain id order, removed ones included. */
  rpc(): RpcSetting[] {
    return this.sql.run('SELECT * FROM rpc_endpoints ORDER BY chain_id').map(storedRpc);
  }

  /** Every global setting, from one read. */
  record(): SettingsRecord {
    return { gasMode: this.gasMode(), rpc: this.rpc() };
  }

  /**
   * Set or remove the value, record the change and write the change log entry in one transaction. The same value again
   * is a change too. `deploy` is GAS_MODE: the text of the deploy value in the entry is `<mode> (deploy config)`.
   */
  setGasMode(mode: GasMode | null, operator: string, deploy: GasMode): GasModeSetting {
    const at = this.now();
    const change: GasModeChange = { by: operator, at };
    this.sql.transaction(() => {
      const before = storedMode(this.value(GAS_MODE_KEY));
      if (mode === null) this.sql.run('DELETE FROM settings WHERE key = ?', GAS_MODE_KEY);
      else this.set(GAS_MODE_KEY, mode);
      this.set(GAS_MODE_CHANGE_KEY, JSON.stringify(change));
      const entry: AuditInput = {
        by: operator,
        chainId: null,
        action: mode === null ? 'gas_mode_reset' : 'gas_mode_set',
        before: gasModeText(before, deploy),
        after: gasModeText(mode, deploy),
        details: []
      };
      insertAuditEntry(this.sql, entry, at);
    });
    return this.gasMode();
  }

  /**
   * Set or remove the dashboard endpoint of a chain, record the change and write the change log entry in one
   * transaction. The entry holds the hosts only, never a URL. A removal of an endpoint that is not set, and a new
   * endpoint past MAX_DASHBOARD_RPC, change nothing.
   */
  setRpc(write: RpcWrite): RpcWriteResult {
    const at = this.now();
    // The closure returns a refusal, or null when it wrote the change.
    const refused = this.sql.transaction((): RpcWriteResult | null => {
      const settings = this.rpc();
      const currentUrl = settings.find(setting => setting.chainId === write.chainId)?.url ?? null;
      const fallback = write.deployHost ?? NOT_SERVED;
      if (write.url === null && currentUrl === null) return { status: 'not_found' };
      const set = settings.filter(setting => setting.url !== null).length;
      if (write.url !== null && currentUrl === null && set >= MAX_DASHBOARD_RPC) return { status: 'limit' };
      this.sql.run(
        `INSERT INTO rpc_endpoints (chain_id, url, change_by, change_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (chain_id) DO UPDATE SET url = excluded.url, change_by = excluded.change_by,
          change_at = excluded.change_at`,
        write.chainId,
        write.url,
        write.operator,
        at
      );
      const entry: AuditInput = {
        by: write.operator,
        chainId: write.chainId,
        action: write.url === null ? 'rpc_removed' : 'rpc_set',
        before: currentUrl === null ? fallback : rpcHostOf(currentUrl),
        after: write.url === null ? fallback : rpcHostOf(write.url),
        details: []
      };
      insertAuditEntry(this.sql, entry, at);
      return null;
    });
    return refused ?? { status: 'ok', record: this.record() };
  }

  /** Append one change log entry in its own transaction. */
  appendAudit(entry: AuditInput): void {
    this.sql.transaction(() => insertAuditEntry(this.sql, entry, this.now()));
  }

  auditPage(query: AuditQuery): AuditRecordPage {
    return readAuditPage(this.sql, query);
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
    read: async () => stub().settingsRecord(),
    setGasMode: async (mode, operator, deploy) => stub().setGasModeSetting(mode, operator, deploy),
    setRpc: async write => stub().setRpcSetting(write),
    appendAudit: async entry => stub().appendAudit(entry),
    auditPage: async query => stub().auditPage(query)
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
