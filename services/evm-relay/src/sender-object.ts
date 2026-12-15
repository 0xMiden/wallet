// The Durable Object of the Sender: one instance per chain, with SQLite storage. It only connects RelaySender to the
// storage, the alarm, the relayer key and the chain RPC. One more instance, named `settings` (SETTINGS_OBJECT_NAME of
// gas-mode.ts), keeps the global settings in SettingsStore and never takes a relay. Each instance builds only the part
// that it uses, so the settings instance has no Sender table and a chain instance has no settings table. The Jest tests
// do not load this file, because `cloudflare:workers` exists only in the Workers runtime.
// eslint-disable-next-line import/no-unresolved -- The Workers runtime provides this module; no package holds it.
import { DurableObject } from 'cloudflare:workers';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';

import type { TargetEntry } from './admin/contract';
import { broadcastTransaction, readFees, readMinedReceipts } from './chain';
import type { GasMode } from './config';
import { SettingsStore, type GasModeSetting } from './gas-mode';
import type { Hex } from './parse';
import { relayerAddress } from './secrets';
import {
  ChainPausedError,
  RelaySender,
  type ChainControl,
  type HistoryPage,
  type HistoryQuery,
  type RelayJob,
  type RelayTransaction,
  type SenderStats,
  type SqlDatabase,
  type SubmitJob,
  type SubmitReply
} from './sender';
import type { Env } from './types';

const PRIVATE_KEY = /^0x[0-9a-fA-F]{64}$/;

export class RelaySenderObject extends DurableObject<Env> {
  private readonly sql: SqlDatabase;
  /** Built at the first call that needs it. */
  private senderInstance: RelaySender | null = null;
  /** Built at the first settings call: only the settings instance gets one. */
  private settingsInstance: SettingsStore | null = null;
  /** The signer of the last key read. A new key value builds a new signer. */
  private signer: { key: string; account: PrivateKeyAccount } | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const { storage } = ctx;
    this.sql = {
      run: (query, ...bindings) => storage.sql.exec(query, ...bindings).toArray(),
      transaction: closure => storage.transactionSync(closure)
    };
  }

  get(id: Hex): RelayJob | null {
    return this.sender().get(id);
  }

  /** The runtime does not keep the class of a thrown error across the RPC, so a paused chain is an answer here. */
  async submit(job: SubmitJob): Promise<SubmitReply> {
    try {
      return await this.sender().submit(job);
    } catch (error) {
      if (error instanceof ChainPausedError) return { status: 'paused' };
      throw error;
    }
  }

  history(query: HistoryQuery): HistoryPage {
    return this.sender().history(query);
  }

  stats(): SenderStats {
    return this.sender().stats();
  }

  control(): ChainControl {
    return this.sender().control();
  }

  setPaused(paused: boolean, operator: string): Promise<ChainControl> {
    return this.sender().setPaused(paused, operator);
  }

  setTargets(targets: TargetEntry[] | null, operator: string): Promise<ChainControl> {
    return this.sender().setTargets(targets, operator);
  }

  /** The gas mode that an operator set. Only the settings instance is called with it (`durableSettings`). */
  gasModeSetting(): GasModeSetting {
    return this.settings().gasMode();
  }

  /** Set the gas mode, or remove it with null. Only the settings instance is called with it. */
  setGasModeSetting(mode: GasMode | null, operator: string): GasModeSetting {
    return this.settings().setGasMode(mode, operator);
  }

  /** The timer: one tick per alarm. The tick arms the next alarm while a relay is pending. */
  alarm(): Promise<void> {
    return this.sender().tick();
  }

  private sender(): RelaySender {
    if (this.senderInstance !== null) return this.senderInstance;
    const { env } = this;
    const { storage } = this.ctx;
    this.senderInstance = new RelaySender({
      sql: this.sql,
      relayer: () => {
        const address = relayerAddress(env);
        if (address === null) throw new Error('RELAYER_PRIVATE_KEY is not valid.');
        return address;
      },
      sign: transaction => this.sign(transaction),
      broadcast: (chainId, raw) => broadcastTransaction(env, chainId, raw),
      receipts: (chainId, hashes) => readMinedReceipts(env, chainId, hashes),
      fees: chainId => readFees(env, chainId),
      alarmAt: () => storage.getAlarm(),
      schedule: atMs => storage.setAlarm(atMs),
      now: () => Date.now()
    });
    return this.senderInstance;
  }

  private settings(): SettingsStore {
    if (this.settingsInstance === null) this.settingsInstance = new SettingsStore(this.sql, () => Date.now());
    return this.settingsInstance;
  }

  private sign(transaction: RelayTransaction): Promise<Hex> {
    const key = this.env.RELAYER_PRIVATE_KEY;
    if (typeof key !== 'string' || !PRIVATE_KEY.test(key)) throw new Error('RELAYER_PRIVATE_KEY is not valid.');
    if (this.signer?.key !== key) this.signer = { key, account: privateKeyToAccount(`0x${key.slice(2)}`) };
    return this.signer.account.signTransaction(transaction);
  }
}
