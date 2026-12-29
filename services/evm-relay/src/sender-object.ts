// The Durable Object of the Sender: one instance per chain, with SQLite storage. It only connects RelaySender to the
// storage, the alarm, the relayer key and the chain RPC. One more instance, named `settings` (SETTINGS_OBJECT_NAME of
// gas-mode.ts), keeps the global settings in SettingsStore and the alert storage in AlertStore (src/alerts/store.ts),
// and never takes a relay. Each instance builds only the part that it uses, so the settings instance has no Sender table
// and a chain instance has no settings table. Only test/sender-object.test.ts loads this file, with a fake of
// `cloudflare:workers`, because that module exists only in the Workers runtime.
// eslint-disable-next-line import/no-unresolved -- The Workers runtime provides this module; no package holds it.
import { DurableObject } from 'cloudflare:workers';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';

import { CONTROL_CACHE_MS, type TargetEntry } from './admin/contract';
import {
  AlertStore,
  type AlertClaim,
  type AlertClaimRequest,
  type AlertRunRead,
  type AlertsRecord,
  type AlertTestStart,
  type SenderRemoval,
  type SenderRemovalResult,
  type SenderWrite,
  type SenderWriteResult
} from './alerts/store';
import type { AuditInput, AuditQuery, AuditRecordPage } from './audit';
import { broadcastTransaction, readFees, readMinedReceipts } from './chain';
import type { GasMode } from './config';
import { durableSettings, SettingsStore, type RpcWrite, type RpcWriteResult, type SettingsRecord } from './gas-mode';
import type { Hex } from './parse';
import { simulateRetries } from './retry-simulation';
import { SenderEndpoints } from './rpc-settings';
import { relayerAddress, relayerKey } from './secrets';
import {
  ChainPausedError,
  RelaySender,
  type ChainControl,
  type ControlWrite,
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

export class RelaySenderObject extends DurableObject<Env> {
  private readonly sql: SqlDatabase;
  /** Built at the first call that needs it. */
  private senderInstance: RelaySender | null = null;
  /** Built at the first settings call: only the settings instance gets one. */
  private settingsInstance: SettingsStore | null = null;
  /** Built at the first alert call: only the settings instance gets one. */
  private alertsInstance: AlertStore | null = null;
  /** The signer of the last key read. A new key value builds a new signer. */
  private signer: { key: Hex; account: PrivateKeyAccount } | null = null;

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

  refresh(id: Hex): Promise<RelayJob | null> {
    return this.sender().refresh(id);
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

  pausedWrite(paused: boolean, operator: string): Promise<ControlWrite> {
    return this.sender().pausedWrite(paused, operator);
  }

  targetsWrite(targets: TargetEntry[] | null, operator: string): Promise<ControlWrite> {
    return this.sender().targetsWrite(targets, operator);
  }

  /** The gas mode and the RPC endpoints. Only the settings instance is called with it (`durableSettings`). */
  settingsRecord(): SettingsRecord {
    return this.settings().record();
  }

  /** Set the gas mode, or remove it with null. Only the settings instance is called with it. */
  setGasModeSetting(mode: GasMode | null, operator: string, deploy: GasMode): SettingsRecord {
    const store = this.settings();
    store.setGasMode(mode, operator, deploy);
    return store.record();
  }

  /** Set or remove the endpoint of a chain. Only the settings instance is called with it. */
  setRpcSetting(write: RpcWrite): RpcWriteResult {
    return this.settings().setRpc(write);
  }

  /** Append a change log entry. Only the settings instance is called with it. */
  appendAudit(entry: AuditInput): void {
    this.settings().appendAudit(entry);
  }

  /** One page of the change log. Only the settings instance is called with it. */
  auditPage(query: AuditQuery): AuditRecordPage {
    return this.settings().auditPage(query);
  }

  // The alert storage (src/alerts/store.ts). Only the settings instance is called with these methods (`durableAlerts`).

  alertsRead(email: string, touch: boolean): AlertsRecord {
    return this.alerts().read(email, touch);
  }

  alertsRecordOperator(email: string): void {
    this.alerts().recordOperator(email);
  }

  alertsSetEnabled(email: string, enabled: boolean): AlertsRecord {
    return this.alerts().setEnabled(email, enabled);
  }

  alertsConnectSender(write: SenderWrite): SenderWriteResult {
    return this.alerts().connectSender(write);
  }

  alertsDisconnectSender(removal: SenderRemoval): SenderRemovalResult {
    return this.alerts().disconnectSender(removal);
  }

  alertsTestStart(email: string): AlertTestStart {
    return this.alerts().testStart(email);
  }

  alertsRunRead(): AlertRunRead {
    return this.alerts().runRead();
  }

  alertsRunClaim(request: AlertClaimRequest): AlertClaim | null {
    return this.alerts().runClaim(request);
  }

  alertsRunFinish(lease: string, state: string): boolean {
    return this.alerts().runFinish(lease, state);
  }

  alertsRunStore(expected: string, next: string): boolean {
    return this.alerts().runStore(expected, next);
  }

  /** The timer: one tick per alarm. The tick arms the next alarm while a relay is pending. */
  alarm(): Promise<void> {
    return this.sender().tick();
  }

  private sender(): RelaySender {
    if (this.senderInstance !== null) return this.senderInstance;
    const { env } = this;
    const { storage } = this.ctx;
    // The endpoint in effect of the chain: the dashboard endpoint, else the secret. The settings read of a chain
    // instance goes to the settings instance, and each instance keeps it for CONTROL_CACHE_MS.
    const settings = durableSettings(env);
    const endpoints = new SenderEndpoints(
      env,
      async () => (await settings.read()).rpc,
      () => Date.now(),
      CONTROL_CACHE_MS
    );
    this.senderInstance = new RelaySender({
      sql: this.sql,
      relayer: () => {
        const address = relayerAddress(env);
        if (address === null) throw new Error('RELAYER_PRIVATE_KEY is not valid.');
        return address;
      },
      sign: transaction => this.sign(transaction),
      broadcast: async (chainId, raw) => broadcastTransaction(await endpoints.env(), chainId, raw),
      receipts: async (chainId, hashes) => readMinedReceipts(await endpoints.env(), chainId, hashes),
      fees: async chainId => readFees(await endpoints.env(), chainId),
      simulate: async (chainId, calls) => simulateRetries(await endpoints.env(), chainId, calls),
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

  private alerts(): AlertStore {
    if (this.alertsInstance === null) this.alertsInstance = new AlertStore(this.sql, () => Date.now());
    return this.alertsInstance;
  }

  private sign(transaction: RelayTransaction): Promise<Hex> {
    const key = relayerKey(this.env);
    if (key === null) throw new Error('RELAYER_PRIVATE_KEY is not valid.');
    if (this.signer?.key !== key) this.signer = { key, account: privateKeyToAccount(key) };
    return this.signer.account.signTransaction(transaction);
  }
}
