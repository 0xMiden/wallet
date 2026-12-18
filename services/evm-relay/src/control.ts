// The run-time controls of each chain, as the public routes use them. The Sender of a chain stores its controls
// (ChainControl in sender.ts), and an operator changes them from the dashboard (src/admin/routes/control.ts). The
// public routes take the chain from the deploy config, then apply its control: a paused chain is not served, and an
// operator's target list is the `allowedTargets` of the chain. The call rules of the chain still apply.
//
// Each isolate keeps the control of a chain for CONTROL_CACHE_MS, so a public route makes at most one Durable Object
// call per chain in that time. A dashboard write updates the cache of the isolate that ran it; another isolate sees the
// change at most CONTROL_CACHE_MS later. GET /v1/relay/{id} and /healthz read no control.
//
// The same cache keeps the global settings that operators set (gas-mode.ts): the gas mode and the RPC endpoints, as one
// entry from one read, with the same age limit and the same failure rules.
import { CONTROL_CACHE_MS } from './admin/contract';
import { targetsOf } from './call-rules';
import type { ChainConfig, RelayConfig } from './config';
import { ApiError, unsupportedChain } from './errors';
import type { GasModeSetting, SettingsClient, SettingsRecord } from './gas-mode';
import type { Hex } from './parse';
import type { ChainControl, SenderDirectory } from './sender';
import type { RequestContext } from './types';

interface CachedControl {
  control: ChainControl;
  /** Milliseconds: the time of the read or the write that gave the value. */
  storedAt: number;
}

interface CachedSettings {
  record: SettingsRecord;
  /** Milliseconds: the time of the read or the write that gave the value. */
  storedAt: number;
}

/**
 * The controls that one isolate holds, keyed by chain id, and the global settings. The clock and the age limit are
 * parameters, so each test gives its own cache.
 */
export class ControlCache {
  private readonly entries = new Map<number, CachedControl>();
  private settingsEntry: CachedSettings | null = null;

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly maxAgeMs: number = CONTROL_CACHE_MS
  ) {}

  /**
   * The control of the chain. A value younger than the age limit needs no read. Else read the Sender. When the read
   * fails, use the last value that the isolate holds, also an expired one. With no value, answer
   * `503 service_unavailable`: the deploy config is never used in place of a control, because an operator's list can
   * narrow the targets.
   */
  async read(senders: SenderDirectory, chainId: number): Promise<ChainControl> {
    const known = this.entries.get(chainId);
    if (known !== undefined && this.now() - known.storedAt < this.maxAgeMs) return known.control;
    let control: ChainControl;
    try {
      control = await senders(chainId).control();
    } catch {
      return this.lastKnown(chainId);
    }
    // A write of this isolate during the read is newer than the read: keep it.
    if (this.entries.get(chainId) === known) this.store(chainId, control);
    return control;
  }

  /** Keep a control that a dashboard write or a direct read gave. */
  store(chainId: number, control: ChainControl): void {
    this.entries.set(chainId, { control, storedAt: this.now() });
  }

  private lastKnown(chainId: number): ChainControl {
    const known = this.entries.get(chainId);
    if (known === undefined) {
      // A fixed text and the chain id only.
      console.error(`evm-relay: the control of chain ${chainId} could not be read.`);
      throw new ApiError(503, 'service_unavailable', 'The service is not available.');
    }
    console.warn(`evm-relay: the control of chain ${chainId} could not be read; the last known value applies.`);
    return known.control;
  }

  /**
   * The global settings: the gas mode and the RPC endpoints. A value younger than the age limit needs no read. Else
   * read the settings. When the read fails, use the last value that the isolate holds, also an expired one. With no
   * value, answer `503 service_unavailable`: the deploy values are never used in place of the settings, because the
   * gas mode decides who pays the gas and an endpoint decides which node the Worker trusts.
   */
  async settings(settings: SettingsClient): Promise<SettingsRecord> {
    const known = this.settingsEntry;
    if (known !== null && this.now() - known.storedAt < this.maxAgeMs) return known.record;
    return this.readSettings(settings, known);
  }

  /**
   * The global settings, read whatever the age of the cached value, as the dashboard shows them. The failure rules of
   * `settings` apply.
   */
  freshSettings(settings: SettingsClient): Promise<SettingsRecord> {
    return this.readSettings(settings, this.settingsEntry);
  }

  /** The gas mode setting of `settings`. */
  async gasMode(settings: SettingsClient): Promise<GasModeSetting> {
    return (await this.settings(settings)).gasMode;
  }

  /** The gas mode setting of `freshSettings`. */
  async freshGasMode(settings: SettingsClient): Promise<GasModeSetting> {
    return (await this.freshSettings(settings)).gasMode;
  }

  /** Keep the settings that a dashboard write or a direct read gave. */
  storeSettings(record: SettingsRecord): void {
    this.settingsEntry = { record, storedAt: this.now() };
  }

  private async readSettings(settings: SettingsClient, known: CachedSettings | null): Promise<SettingsRecord> {
    let record: SettingsRecord;
    try {
      record = await settings.read();
    } catch {
      return this.lastKnownSettings();
    }
    // A write of this isolate during the read is newer than the read: keep it.
    if (this.settingsEntry === known) this.storeSettings(record);
    return record;
  }

  private lastKnownSettings(): SettingsRecord {
    const known = this.settingsEntry;
    if (known === null) {
      // A fixed text only. The text predates the RPC settings; the read gives both.
      console.error('evm-relay: the gas mode setting could not be read.');
      throw new ApiError(503, 'service_unavailable', 'The service is not available.');
    }
    console.warn('evm-relay: the gas mode setting could not be read; the last known value applies.');
    return known.record;
  }
}

/** The cache of the isolate. */
export const sharedControls = new ControlCache();

/**
 * The targets of the deploy config of a chain: its `allowedTargets`, else the distinct targets of its call rules in
 * rule order. An empty list: the chain has no rule and relays no call.
 */
export function deployTargets(chain: ChainConfig): Hex[] {
  if (chain.allowedTargets !== null) return [...chain.allowedTargets];
  return chain.allowedCalls === null ? [] : targetsOf(chain.allowedCalls);
}

/**
 * The chain with its control applied: null when the chain is paused. The operator's list becomes the `allowedTargets`
 * of the chain. The call rules of the chain stay, so on a chain with rules a call must match a rule and go to an
 * address of the list: the list can only narrow the rules. An address of the list that no rule names is left out
 * (the rules can change with a deploy after the operator set the list). A list with no address left relays no call.
 */
export function chainInEffect(chain: ChainConfig, control: ChainControl): ChainConfig | null {
  if (control.paused) return null;
  if (control.targets === null) return chain;
  const listed = control.targets.map(target => target.address);
  if (chain.allowedCalls === null) return { ...chain, allowedTargets: listed };
  const ruled = targetsOf(chain.allowedCalls);
  return { ...chain, allowedTargets: listed.filter(target => ruled.includes(target)) };
}

/**
 * A served chain of the deploy config, with its control applied. A paused chain is `400 unsupported_chain`, the same
 * answer as for a chain that the Worker does not serve. One Durable Object call at most.
 */
export async function liveChain(context: RequestContext, chain: ChainConfig): Promise<ChainConfig> {
  const control = await context.controls.read(context.senders, chain.chainId);
  const live = chainInEffect(chain, control);
  if (live === null) throw unsupportedChain();
  return live;
}

/** The chain of a request: it must be served by the deploy config and not paused. */
export function servedChain(config: RelayConfig, chainId: number): ChainConfig {
  const chain = config.chains.get(chainId);
  if (chain === undefined) throw unsupportedChain();
  return chain;
}

/**
 * Every served chain that is not paused, in chain id order, with its control applied. The reads run in parallel. A
 * read that fails with no known value fails the route with `503 service_unavailable`.
 */
export async function liveChains(context: RequestContext, config: RelayConfig): Promise<ChainConfig[]> {
  const chains = [...config.chains.values()].sort((left, right) => left.chainId - right.chainId);
  const live = await Promise.all(
    chains.map(async chain => chainInEffect(chain, await context.controls.read(context.senders, chain.chainId)))
  );
  return live.filter((chain): chain is ChainConfig => chain !== null);
}
