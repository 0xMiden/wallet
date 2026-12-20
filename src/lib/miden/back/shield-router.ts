import { decodeFunctionResult, encodeFunctionData, erc20Abi, hexToString, toHex, type Address, type Hex } from 'viem';
import browser, { Runtime } from 'webextension-polyfill';

import { evmRpcChain } from 'lib/evm/rpc-chain';
import type { BatchCall } from 'lib/evm-relay/batch';
import { extensionBadgeArbiter } from 'lib/extension/badge-arbiter';
import * as Actions from 'lib/miden/back/actions';
import { store } from 'lib/miden/back/store';
import type { IShieldBurner, ShieldBurnerMode } from 'lib/miden/db/types';
import { normalizeShieldOrigin } from 'lib/miden/shield-key/derive';
import { isMobile } from 'lib/platform';
import { isBurnerShieldEnabled } from 'lib/remote-config/values';
import { WalletStatus, type RelaySignRequest } from 'lib/shared/types';
import {
  isShieldPagePayload,
  type SerializedApprovalIntent,
  type SerializedSimulationResult,
  type ShieldPagePayload,
  type ShieldPendingConfirmView,
  type ShieldPushEventEnvelope,
  type ShieldTabStateSnapshot
} from 'lib/shield/bridge-types';
import { SHIELD_CHAIN_METADATA, SHIELD_DEFAULT_CHAIN_ID, isShieldSupportedChain } from 'lib/shield/constants';
import {
  SHIELD_READ_ONLY_RPC_METHODS,
  ShieldProviderRpcError,
  createShieldEip1193Provider,
  defaultReadRpc,
  type ShieldConfirmContext,
  type ShieldConfirmDecision,
  type ShieldEip1193Provider
} from 'lib/shield/provider';

export { isShieldPagePayload };

const FAST_PATH_METHODS = new Set<string>([
  ...SHIELD_READ_ONLY_RPC_METHODS,
  'eth_requestAccounts',
  'eth_accounts',
  'eth_chainId',
  'net_version',
  'wallet_getCapabilities',
  'wallet_getPermissions',
  'wallet_requestPermissions',
  'wallet_revokePermissions',
  'wallet_switchEthereumChain',
  'wallet_addEthereumChain',
  'wallet_getCallsStatus',
  'wallet_showCallsStatus'
]);

interface TabMetaState {
  tabId: number;
  origin: string;
  title?: string;
  favicon?: string;
  zone: 'private' | 'public';
  chainId: number;
  burner: IShieldBurner | null;
}

interface PendingConfirmEntry {
  view: ShieldPendingConfirmView;
  accountPublicKey: string;
  resolve: (decision: ShieldConfirmDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ShieldRouterDeps {
  isEnabled: () => boolean;
  isUnlocked: () => boolean;
  getActiveAccountPublicKey: () => string | null;
  getOrCreateBurner: typeof Actions.shieldGetOrCreateBurner;
  getBurner?: (accountPublicKey: string, origin: string) => Promise<IShieldBurner | undefined>;
  rotateBurner: typeof Actions.shieldRotateBurner;
  updateBurner: typeof Actions.shieldUpdateBurner;
  listBurners: typeof Actions.shieldListBurners;
  signEvmOp: typeof Actions.shieldSignEvmOp;
  signSlotEvmOp: typeof Actions.shieldSignSlotEvmOp;
  previewAddresses: typeof Actions.shieldPreviewAddresses;
  signPersonalMessage: typeof Actions.shieldSignPersonalMessage;
  signTypedData: typeof Actions.shieldSignTypedData;
  readRpc: (chainId: number, method: string, params: unknown) => Promise<unknown>;
  broadcastState: (state: ShieldTabStateSnapshot) => void;
  sendTabMessage: (tabId: number, envelope: ShieldPushEventEnvelope) => Promise<void>;
  openFallbackConfirmWindow: (confirmId: string) => Promise<void>;
  hasActiveSidePanel: () => boolean;
}

export function createDisabledShieldSnapshot(): ShieldTabStateSnapshot {
  return {
    tabId: null,
    origin: null,
    zone: 'private',
    chainId: SHIELD_DEFAULT_CHAIN_ID,
    burner: null,
    pendingConfirm: null
  };
}

const CONFIRM_TIMEOUT_MS = 5 * 60_000;
const SESSION_CONNECTED_KEY = 'shield_connected_origins_v1';
const TOKEN_META_TIMEOUT_MS = 1_500;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([promise, new Promise<null>(resolve => setTimeout(() => resolve(null), ms))]).catch(() => null);
}

async function resolveApprovalTokenMeta(
  chainId: number,
  token: Address,
  standard: 'erc20' | 'permit2' | 'nft-all',
  readRpc: (chainId: number, method: string, params: unknown) => Promise<unknown>
): Promise<{ tokenSymbol?: string; tokenDecimals?: number }> {
  if (standard === 'nft-all') return {};
  const meta = SHIELD_CHAIN_METADATA[chainId];
  const lowerToken = token.toLowerCase();
  if (meta) {
    if (lowerToken === meta.usdc.toLowerCase()) return { tokenSymbol: 'USDC', tokenDecimals: 6 };
    if (lowerToken === meta.wrappedNative.toLowerCase()) {
      return { tokenSymbol: meta.wrappedSymbol, tokenDecimals: 18 };
    }
  }
  const decCall = encodeFunctionData({ abi: erc20Abi, functionName: 'decimals' });
  const symCall = encodeFunctionData({ abi: erc20Abi, functionName: 'symbol' });
  const [decRes, symRes] = await Promise.allSettled([
    withTimeout(readRpc(chainId, 'eth_call', [{ to: token, data: decCall }, 'latest']), TOKEN_META_TIMEOUT_MS),
    withTimeout(readRpc(chainId, 'eth_call', [{ to: token, data: symCall }, 'latest']), TOKEN_META_TIMEOUT_MS)
  ]);
  let tokenDecimals: number | undefined;
  let tokenSymbol: string | undefined;
  if (decRes.status === 'fulfilled') {
    const rawDec = decRes.value;
    if (typeof rawDec === 'string' && rawDec.startsWith('0x') && rawDec.length > 2) {
      try {
        const dec = Number(decodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', data: rawDec as Hex }));
        if (Number.isSafeInteger(dec) && dec >= 0 && dec <= 36) tokenDecimals = dec;
      } catch {
        // Ignore malformed decimals response so symbol can still resolve.
      }
    }
  }
  if (symRes.status === 'fulfilled') {
    const rawSym = symRes.value;
    if (typeof rawSym === 'string' && rawSym.startsWith('0x') && rawSym.length > 2) {
      let sym = '';
      try {
        sym = String(decodeFunctionResult({ abi: erc20Abi, functionName: 'symbol', data: rawSym as Hex })).trim();
      } catch {
        if (rawSym.length === 66) {
          try {
            sym = hexToString(rawSym as Hex, { size: 32 })
              .split('\0')
              .join('')
              .trim();
          } catch {
            sym = '';
          }
        }
      }
      if (sym) tokenSymbol = sym.slice(0, 24);
    }
  }
  return {
    ...(tokenSymbol ? { tokenSymbol } : {}),
    ...(tokenDecimals !== undefined ? { tokenDecimals } : {})
  };
}

function serializeSimulation(
  sim: ShieldConfirmContext['simulation'],
  assetMetaMap?: Map<string, { tokenSymbol?: string; tokenDecimals?: number }>
): SerializedSimulationResult | undefined {
  if (!sim) return undefined;
  return {
    ok: sim.ok,
    gasEstimate: sim.gasEstimate === null ? null : sim.gasEstimate.toString(),
    limitedSimulation: sim.limitedSimulation,
    assetChanges: sim.assetChanges.map(c => {
      const meta = assetMetaMap?.get(c.token.toLowerCase());
      return {
        ...c,
        amount: c.amount.toString(),
        ...(meta?.tokenSymbol ? { tokenSymbol: meta.tokenSymbol } : {}),
        ...(meta?.tokenDecimals !== undefined ? { tokenDecimals: meta.tokenDecimals } : {})
      };
    }),
    approvalChanges: sim.approvalChanges.map(a => ({ ...a, amount: a.amount.toString() })),
    ...(sim.revertReason !== undefined ? { revertReason: sim.revertReason } : {})
  };
}

function serializeApprovals(
  intents: ShieldConfirmContext['detectedApprovals'],
  metaMap?: Map<string, { tokenSymbol?: string; tokenDecimals?: number }>
): SerializedApprovalIntent[] | undefined {
  return intents?.map(i => {
    const meta = metaMap?.get(`${i.token.toLowerCase()}:${i.standard}`);
    return {
      ...i,
      amount: i.amount.toString(),
      ...(meta?.tokenSymbol ? { tokenSymbol: meta.tokenSymbol } : {}),
      ...(meta?.tokenDecimals !== undefined ? { tokenDecimals: meta.tokenDecimals } : {})
    };
  });
}

function estimateDisplayFeeUsd(ctx: ShieldConfirmContext): string | undefined {
  if (ctx.kind !== 'tx') return undefined;
  const gas = ctx.simulation?.gasEstimate;
  if (!gas || gas <= 0n) return '~$0.02';
  // Conservative L2 estimate at ~0.05 gwei & $3k ETH -> ~0.15 micro-USD per 1k gas; clamped to $0.50 cap.
  const cents = Math.min(50, Math.max(1, Number((gas * 15n) / 100_000_000n) || 1));
  return `$${(cents / 100).toFixed(2)}`;
}

function createDefaultReadRpc() {
  return defaultReadRpc(chainId => {
    const chain = evmRpcChain(chainId);
    const url = chain?.rpcUrls.default.http[0];
    if (!url) throw new ShieldProviderRpcError(4902, `No RPC URL configured for chain ${chainId}`);
    return url;
  });
}

function defaultSendTabMessage(tabId: number, envelope: ShieldPushEventEnvelope): Promise<void> {
  const send = browser?.tabs?.sendMessage;
  if (typeof send !== 'function') return Promise.resolve();
  return Promise.resolve(send(tabId, envelope, { frameId: 0 }))
    .then(() => undefined)
    .catch(() => undefined);
}

async function defaultOpenConfirmWindow(confirmId: string): Promise<void> {
  const create = browser?.windows?.create;
  if (typeof create !== 'function') return;
  const url = browser.runtime.getURL(`confirm.html#?shieldConfirm=${encodeURIComponent(confirmId)}`);
  await create({
    url,
    type: 'popup',
    width: 390,
    height: 620,
    focused: true
  }).catch(() => undefined);
}

export class ShieldBackRouter {
  private activeTabId: number | null = null;
  private sidePanelOpen = false;
  private readonly sidePanelPorts = new Set<Runtime.Port>();
  private readonly tabSeqById = new Map<number, number>();
  private readonly mobileSeqByKey = new Map<string, number>();
  private lastTabActivationSeq = 0;
  private lastMobileActivationSeq = 0;
  private broadcastFn: ((state: ShieldTabStateSnapshot) => void) | null = null;
  private webViewSenderFn: ((origin: string, envelope: ShieldPushEventEnvelope) => Promise<void>) | null = null;
  private readonly mobileSessions = new Map<string, Omit<TabMetaState, 'tabId'>>();
  private activeMobileSessionId: string | null = null;
  private readonly tabsById = new Map<number, TabMetaState>();
  private readonly providers = new Map<string, ShieldEip1193Provider>();
  private readonly pendingConfirms = new Map<string, PendingConfirmEntry>();
  private readonly connectedOrigins = new Set<string>();
  private sessionHydrated = false;
  private sessionHydrationPromise: Promise<void> | null = null;
  private sessionHydrationEpoch = 0;
  private pendingOriginDeltas: Array<{ type: 'reset' } | { type: 'delete'; key: string }> = [];

  constructor(private readonly depsOverride?: Partial<ShieldRouterDeps>) {}

  setBroadcast(fn: (state: ShieldTabStateSnapshot) => void): void {
    this.broadcastFn = fn;
  }

  setWebViewEventSender(fn: ((origin: string, envelope: ShieldPushEventEnvelope) => Promise<void>) | null): void {
    this.webViewSenderFn = fn;
  }

  setActiveMobileSession(sessionId: string | null): void {
    if (!this.deps().isEnabled()) return;
    this.activeMobileSessionId = sessionId;
    this.emitSnapshot(this.buildSnapshot());
  }

  private resolveMobileKey(sessionId?: string): string {
    return sessionId && sessionId.length > 0 ? sessionId : '__default__';
  }

  ensureSessionHydrated(): Promise<void> {
    if (!this.deps().isEnabled()) return Promise.resolve();
    return this.loadConnectedOrigins();
  }

  private async loadConnectedOrigins(): Promise<void> {
    if (this.sessionHydrated) return;
    if (this.sessionHydrationPromise) {
      await this.sessionHydrationPromise;
      return;
    }
    const epoch = ++this.sessionHydrationEpoch;
    const run = (async () => {
      let loaded: string[] = [];
      try {
        const sess = (
          browser as unknown as { storage?: { session?: { get(k: string): Promise<Record<string, unknown>> } } }
        )?.storage?.session;
        if (sess && typeof sess.get === 'function') {
          const stored = await sess.get(SESSION_CONNECTED_KEY);
          const list = stored?.[SESSION_CONNECTED_KEY];
          if (Array.isArray(list)) {
            loaded = list.filter((item): item is string => typeof item === 'string');
          }
        }
      } catch {
        // Optional in mobile/test runtimes.
      }

      if (this.sessionHydrationEpoch !== epoch) {
        return;
      }

      this.connectedOrigins.clear();
      for (const item of loaded) {
        this.connectedOrigins.add(item);
      }
      const hadDeltas = this.pendingOriginDeltas.length > 0;
      for (const delta of this.pendingOriginDeltas) {
        if (delta.type === 'reset') {
          this.connectedOrigins.clear();
        } else if (delta.type === 'delete') {
          this.connectedOrigins.delete(delta.key);
        }
      }
      this.pendingOriginDeltas = [];
      this.sessionHydrated = true;
      this.sessionHydrationPromise = null;
      if (hadDeltas) {
        this.persistConnectedOrigins();
      }
    })();
    this.sessionHydrationPromise = run;
    await run;
  }

  private persistConnectedOrigins(): void {
    if (!this.deps().isEnabled()) return;
    try {
      const sess = (
        browser as unknown as {
          storage?: { session?: { set(items: Record<string, unknown>): Promise<void> } };
        }
      )?.storage?.session;
      if (!sess || typeof sess.set !== 'function') return;
      void sess.set({ [SESSION_CONNECTED_KEY]: Array.from(this.connectedOrigins) }).catch(() => undefined);
    } catch {
      // Optional in mobile/test runtimes.
    }
  }

  private markOriginConnected(accountPublicKey: string, origin: string): void {
    this.connectedOrigins.add(`${accountPublicKey}::${origin}`);
    this.persistConnectedOrigins();
  }

  private unmarkOriginConnected(accountPublicKey: string, origin: string): void {
    const key = `${accountPublicKey}::${origin}`;
    this.connectedOrigins.delete(key);
    if (!this.sessionHydrated) {
      this.pendingOriginDeltas.push({ type: 'delete', key });
      return;
    }
    this.persistConnectedOrigins();
  }

  private getActiveUnlockedAccount(d = this.deps()): string | null {
    return d.isUnlocked() ? d.getActiveAccountPublicKey() : null;
  }

  private deps(): ShieldRouterDeps {
    return {
      isEnabled: isBurnerShieldEnabled,
      isUnlocked: () => store.getState().status === WalletStatus.Ready,
      getActiveAccountPublicKey: () => store.getState().currentAccount?.publicKey ?? null,
      getOrCreateBurner: Actions.shieldGetOrCreateBurner,
      rotateBurner: Actions.shieldRotateBurner,
      updateBurner: Actions.shieldUpdateBurner,
      listBurners: Actions.shieldListBurners,
      signEvmOp: Actions.shieldSignEvmOp,
      signSlotEvmOp: Actions.shieldSignSlotEvmOp,
      previewAddresses: Actions.shieldPreviewAddresses,
      signPersonalMessage: Actions.shieldSignPersonalMessage,
      signTypedData: Actions.shieldSignTypedData,
      readRpc: createDefaultReadRpc(),
      broadcastState: state => this.broadcastFn?.(state),
      sendTabMessage: defaultSendTabMessage,
      openFallbackConfirmWindow: defaultOpenConfirmWindow,
      hasActiveSidePanel: () => this.sidePanelOpen || this.sidePanelPorts.size > 0,
      ...this.depsOverride
    };
  }

  private bumpTabSeq(tabId: number): number {
    const next = (this.tabSeqById.get(tabId) ?? 0) + 1;
    this.tabSeqById.set(tabId, next);
    return next;
  }

  private bumpMobileSeq(mKey: string): number {
    const next = (this.mobileSeqByKey.get(mKey) ?? 0) + 1;
    this.mobileSeqByKey.set(mKey, next);
    return next;
  }

  private isOriginOpen(origin: string): boolean {
    for (const tab of this.tabsById.values()) {
      if (tab.origin === origin) return true;
    }
    for (const session of this.mobileSessions.values()) {
      if (session.origin === origin) return true;
    }
    return false;
  }

  private rejectPendingConfirmsForOrigin(origin: string, accountPublicKey?: string): boolean {
    let rejected = false;
    for (const [id, entry] of Array.from(this.pendingConfirms.entries())) {
      if (entry.view.origin !== origin) continue;
      if (accountPublicKey && entry.accountPublicKey !== accountPublicKey) continue;
      clearTimeout(entry.timer);
      this.pendingConfirms.delete(id);
      entry.resolve({ approved: false });
      rejected = true;
    }
    return rejected;
  }

  private cleanupRemovedOrigin(removed: Pick<TabMetaState, 'origin' | 'zone' | 'burner'> | undefined): boolean {
    if (!removed || this.isOriginOpen(removed.origin)) {
      return false;
    }
    const rejected = this.rejectPendingConfirmsForOrigin(removed.origin);
    if (removed.zone === 'public' && removed.burner?.mode === 'oneshot') {
      const d = this.deps();
      const pk = this.getActiveUnlockedAccount(d);
      if (
        pk &&
        removed.burner.accountPublicKey === pk &&
        (!this.sessionHydrated || this.connectedOrigins.has(`${pk}::${removed.origin}`))
      ) {
        this.unmarkOriginConnected(pk, removed.origin);
        this.providers.delete(`${pk}::${removed.origin}`);
        void d.rotateBurner(pk, removed.origin, removed.burner.chainId).catch(() => undefined);
      }
    }
    return rejected;
  }

  setSidePanelOpen(open: boolean, port?: Runtime.Port): void {
    if (!this.deps().isEnabled()) return;
    if (port) {
      if (open) {
        this.sidePanelPorts.add(port);
      } else {
        this.sidePanelPorts.delete(port);
        if (this.sidePanelPorts.size === 0) {
          this.sidePanelOpen = false;
        }
      }
      return;
    }
    this.sidePanelOpen = open;
    if (!open) {
      this.sidePanelPorts.clear();
    }
  }

  onTabActivated(tabId: number): void {
    if (!this.deps().isEnabled()) return;
    if (!Number.isSafeInteger(tabId) || tabId < 0) return;
    this.lastTabActivationSeq += 1;
    this.activeTabId = tabId;
    const state = this.tabsById.get(tabId);
    extensionBadgeArbiter.setTabZone(tabId, state?.zone ?? 'private', true);
    this.emitSnapshot(this.buildSnapshot());
  }

  onTabRemoved(tabId: number): void {
    if (!this.deps().isEnabled()) return;
    this.bumpTabSeq(tabId);
    this.lastTabActivationSeq += 1;
    const removed = this.tabsById.get(tabId);
    this.tabsById.delete(tabId);
    extensionBadgeArbiter.removeTab(tabId);
    let snapshotDirty = this.activeTabId === tabId;
    if (this.activeTabId === tabId) {
      this.activeTabId = null;
    }
    if (this.cleanupRemovedOrigin(removed)) {
      snapshotDirty = true;
    }
    if (snapshotDirty) {
      this.emitSnapshot(this.buildSnapshot());
    }
  }

  onMobileSessionClosed(sessionId: string): void {
    if (!this.deps().isEnabled()) return;
    const mKey = this.resolveMobileKey(sessionId);
    this.bumpMobileSeq(mKey);
    this.lastMobileActivationSeq += 1;
    const removed = this.mobileSessions.get(mKey);
    if (!removed && this.activeMobileSessionId !== mKey) return;
    this.mobileSessions.delete(mKey);
    let snapshotDirty = this.activeMobileSessionId === mKey;
    if (this.activeMobileSessionId === mKey) {
      this.activeMobileSessionId = null;
    }
    if (this.cleanupRemovedOrigin(removed)) {
      snapshotDirty = true;
    }
    if (snapshotDirty) {
      this.emitSnapshot(this.buildSnapshot());
    }
  }

  getActiveTabState(): ShieldTabStateSnapshot {
    if (!this.deps().isEnabled()) return createDisabledShieldSnapshot();
    return this.buildSnapshot();
  }

  getPendingConfirm(confirmId: string): ShieldPendingConfirmView | null {
    if (!this.deps().isEnabled()) return null;
    return this.pendingConfirms.get(confirmId)?.view ?? null;
  }

  resolveConfirm(
    confirmId: string,
    approved: boolean,
    clampedCalls?: Array<{ to: Address; value: string; data: Hex }>
  ): boolean {
    if (!this.deps().isEnabled()) return false;
    const pending = this.pendingConfirms.get(confirmId);
    if (!pending) return false;
    const parsedClamped: BatchCall[] | undefined = clampedCalls?.map(c => ({
      to: c.to,
      value: BigInt(c.value),
      data: c.data
    }));
    clearTimeout(pending.timer);
    this.pendingConfirms.delete(confirmId);
    pending.resolve({ approved, ...(parsedClamped ? { clampedCalls: parsedClamped } : {}) });
    this.emitSnapshot(this.buildSnapshot());
    return true;
  }

  private emitSnapshot(snap: ShieldTabStateSnapshot): void {
    const d = this.deps();
    if (!d.isEnabled()) return;
    try {
      d.broadcastState(snap);
    } catch {
      // Non-fatal
    }
  }

  private hasUntrackedActiveContext(effective: { tabId: number | null; origin: string } | null): boolean {
    return (
      effective === null &&
      this.activeTabId === null &&
      this.activeMobileSessionId === null &&
      this.tabsById.size === 0 &&
      this.mobileSessions.size === 0
    );
  }

  private buildSnapshot(): ShieldTabStateSnapshot {
    const tab = this.activeTabId !== null ? (this.tabsById.get(this.activeTabId) ?? null) : null;
    const activeMobile =
      this.activeMobileSessionId !== null ? (this.mobileSessions.get(this.activeMobileSessionId) ?? null) : null;
    const effective = tab ?? (this.activeTabId === null && activeMobile ? { tabId: null, ...activeMobile } : null);
    const allowUntrackedFallback = this.hasUntrackedActiveContext(effective);
    let firstConfirm: ShieldPendingConfirmView | null = null;
    for (const entry of this.pendingConfirms.values()) {
      if (effective ? entry.view.origin === effective.origin : allowUntrackedFallback) {
        firstConfirm = entry.view;
        break;
      }
    }
    const d = this.deps();
    const pk = d.isUnlocked() ? d.getActiveAccountPublicKey() : null;
    const connectedOrigins = pk
      ? Array.from(this.connectedOrigins)
          .filter(k => k.startsWith(`${pk}::`))
          .map(k => k.slice(pk.length + 2))
      : [];
    return {
      tabId: effective?.tabId ?? this.activeTabId,
      origin: effective?.origin ?? null,
      title: effective?.title,
      favicon: effective?.favicon,
      zone: effective?.zone ?? 'private',
      chainId: effective?.chainId ?? SHIELD_DEFAULT_CHAIN_ID,
      burner: effective?.burner ?? null,
      pendingConfirm: firstConfirm,
      connectedOrigins
    };
  }

  private providerFor(accountPublicKey: string, origin: string): ShieldEip1193Provider {
    const key = `${accountPublicKey}::${origin}`;
    const existing = this.providers.get(key);
    if (existing) return existing;
    const provider = this.createProvider(accountPublicKey, origin);
    this.providers.set(key, provider);
    return provider;
  }

  private createProvider(accountPublicKey: string, origin: string): ShieldEip1193Provider {
    const d = this.deps();
    const resolveActiveBurner =
      d.getBurner ??
      (async (pk: string, orig: string) => {
        const normalized = normalizeShieldOrigin(orig);
        const list = await d.listBurners(pk, false);
        return list.find(b => b.origin === normalized && !b.retiredAt);
      });
    return createShieldEip1193Provider({
      origin,
      accountPublicKey,
      getBurner: resolveActiveBurner,
      getOrCreateBurner: d.getOrCreateBurner,
      updateBurner: d.updateBurner,
      signEvmOp: (pk, orig, cid, req, expected) => d.signEvmOp(pk, orig, cid, req as RelaySignRequest, expected),
      signPersonalMessage: d.signPersonalMessage,
      signTypedData: d.signTypedData,
      readRpc: d.readRpc,
      confirmAction: ctx => this.requestUserConfirmation(ctx, accountPublicKey),
      quoteJitUsdcToWeth: async ({ chainId, burnerAddress, shortfallWei }) => {
        const chainMeta = SHIELD_CHAIN_METADATA[chainId];
        if (!chainMeta) {
          throw new ShieldProviderRpcError(4902, `Unsupported Shield chain ${chainId}`);
        }
        try {
          const rawWeth = await d.readRpc(chainId, 'eth_call', [
            {
              to: chainMeta.wrappedNative,
              data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [burnerAddress] })
            },
            'latest'
          ]);
          const wethBalance =
            typeof rawWeth === 'string' && rawWeth.startsWith('0x') && rawWeth.length > 2 ? BigInt(rawWeth) : 0n;
          if (wethBalance >= shortfallWei) {
            return [];
          }
        } catch {
          // Fall through to explicit insufficient ETH error below.
        }
        throw new ShieldProviderRpcError(
          4902,
          `Insufficient ${chainMeta.nativeSymbol} or ${chainMeta.wrappedSymbol} for value call. Send ${chainMeta.nativeSymbol} or ${chainMeta.wrappedSymbol} to this burner first.`
        );
      },
      onJobSettled: async settledBurner => {
        if (settledBurner.mode !== 'oneshot') return;
        try {
          if (this.getActiveUnlockedAccount(d) !== accountPublicKey) return;
          await this.loadConnectedOrigins();
          if (!this.connectedOrigins.has(`${accountPublicKey}::${origin}`)) return;
          const current = await resolveActiveBurner(accountPublicKey, origin);
          if (
            !current ||
            current.epoch !== settledBurner.epoch ||
            current.address.toLowerCase() !== settledBurner.address.toLowerCase()
          ) {
            return;
          }
          const rotated = await d.rotateBurner(accountPublicKey, origin, settledBurner.chainId);
          await this.onBurnerRotated(accountPublicKey, origin, rotated);
        } catch (err) {
          console.warn('[ShieldBackRouter] One-shot post-settlement rotation failed:', err);
        }
      }
    });
  }

  private async hydrateProviderIfConnected(
    accountPublicKey: string,
    origin: string,
    provider: ShieldEip1193Provider
  ): Promise<IShieldBurner | null> {
    await this.loadConnectedOrigins();
    const key = `${accountPublicKey}::${origin}`;
    if (!this.connectedOrigins.has(key)) {
      if (provider.getConnectedBurner()) {
        await provider.request({ method: 'wallet_revokePermissions' }).catch(() => undefined);
      }
      return null;
    }
    const existing = provider.getConnectedBurner();
    if (existing) {
      return existing;
    }
    const list = await this.deps()
      .listBurners(accountPublicKey, false)
      .catch(() => []);
    const active = list.find(b => b.origin === origin && !b.retiredAt) ?? null;
    if (active) {
      provider.hydrateConnectedBurner(active);
    }
    return active;
  }

  private async requestUserConfirmation(
    ctx: ShieldConfirmContext,
    accountPublicKey: string
  ): Promise<ShieldConfirmDecision> {
    const id = `sh_cfm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const d = this.deps();
    let metaMap: Map<string, { tokenSymbol?: string; tokenDecimals?: number }> | undefined;
    let assetMetaMap: Map<string, { tokenSymbol?: string; tokenDecimals?: number }> | undefined;
    const erc20AssetTokens = Array.from(
      new Set(
        (ctx.simulation?.assetChanges ?? [])
          .filter(c => c.tokenType === 'erc20')
          .map(c => c.token.toLowerCase() as Address)
      )
    );
    if ((ctx.detectedApprovals && ctx.detectedApprovals.length > 0) || erc20AssetTokens.length > 0) {
      metaMap = new Map();
      assetMetaMap = new Map();
      await Promise.all([
        ...(ctx.detectedApprovals ?? []).map(async a => {
          const m = await resolveApprovalTokenMeta(ctx.chainId, a.token, a.standard, d.readRpc);
          metaMap!.set(`${a.token.toLowerCase()}:${a.standard}`, m);
          if (a.standard === 'erc20') {
            assetMetaMap!.set(a.token.toLowerCase(), m);
          }
        }),
        ...erc20AssetTokens.map(async token => {
          if (assetMetaMap!.has(token)) return;
          const m = await resolveApprovalTokenMeta(ctx.chainId, token, 'erc20', d.readRpc);
          assetMetaMap!.set(token, m);
        })
      ]);
    }
    const view: ShieldPendingConfirmView = {
      id,
      kind: ctx.kind,
      origin: ctx.origin,
      chainId: ctx.chainId,
      burnerAddress: ctx.burner.address,
      mode: ctx.burner.mode,
      dirtyApprovals: ctx.burner.dirtyApprovals,
      calls: ctx.calls?.map(c => ({ to: c.to, value: c.value.toString(), data: c.data })),
      simulation: serializeSimulation(ctx.simulation, assetMetaMap),
      detectedApprovals: serializeApprovals(ctx.detectedApprovals, metaMap),
      message: ctx.message,
      typedData: ctx.typedData,
      feeEstimateUsd: ctx.feeEstimateUsd ?? estimateDisplayFeeUsd(ctx),
      createdAt: Date.now()
    };
    return new Promise<ShieldConfirmDecision>(resolve => {
      const timer = setTimeout(() => {
        if (this.pendingConfirms.delete(id)) {
          this.emitSnapshot(this.buildSnapshot());
          resolve({ approved: false });
        }
      }, CONFIRM_TIMEOUT_MS);
      const preSnap = this.buildSnapshot();
      const sidePanelShowingCtx =
        this.deps().hasActiveSidePanel() &&
        (preSnap.origin === ctx.origin ||
          (preSnap.origin === null &&
            this.activeTabId === null &&
            this.activeMobileSessionId === null &&
            this.tabsById.size === 0 &&
            this.mobileSessions.size === 0));
      this.pendingConfirms.set(id, { view, accountPublicKey, resolve, timer });
      this.emitSnapshot(this.buildSnapshot());
      if (!sidePanelShowingCtx && !isMobile()) {
        void this.deps().openFallbackConfirmWindow(id);
      }
    });
  }

  private updateTabsForOrigin(
    origin: string,
    updater: (tab: TabMetaState) => void,
    pushEnvelope?: ShieldPushEventEnvelope
  ): void {
    const d = this.deps();
    for (const tab of this.tabsById.values()) {
      if (tab.origin !== origin) continue;
      updater(tab);
      extensionBadgeArbiter.setTabZone(tab.tabId, tab.zone, tab.tabId === this.activeTabId);
      if (pushEnvelope) void d.sendTabMessage(tab.tabId, pushEnvelope);
    }
    for (const [mKey, mState] of this.mobileSessions.entries()) {
      if (mState.origin !== origin) continue;
      const tmp: TabMetaState = { tabId: -1, ...mState };
      updater(tmp);
      this.mobileSessions.set(mKey, {
        origin: tmp.origin,
        title: tmp.title,
        favicon: tmp.favicon,
        zone: tmp.zone,
        chainId: tmp.chainId,
        burner: tmp.burner
      });
    }
    if (pushEnvelope && this.webViewSenderFn) {
      void this.webViewSenderFn(origin, pushEnvelope).catch(() => undefined);
    }
    this.emitSnapshot(this.buildSnapshot());
  }

  async connectTabFromPanel(
    accountPublicKey: string,
    rawOrigin: string,
    chainId = SHIELD_DEFAULT_CHAIN_ID,
    mode: ShieldBurnerMode = 'sticky'
  ): Promise<ShieldTabStateSnapshot> {
    const d = this.deps();
    if (!d.isEnabled()) {
      throw new ShieldProviderRpcError(4100, 'Burner Shield is disabled');
    }
    const activePk = this.getActiveUnlockedAccount(d);
    if (!activePk || activePk !== accountPublicKey) {
      throw new ShieldProviderRpcError(4100, 'Burner Shield account is locked or inactive');
    }
    const origin = normalizeShieldOrigin(rawOrigin);
    if (!isShieldSupportedChain(chainId)) {
      throw new ShieldProviderRpcError(4902, `Unsupported Shield chain ${chainId}`);
    }
    await this.loadConnectedOrigins();
    const provider = this.providerFor(accountPublicKey, origin);
    let createdBurner = await this.deps().getOrCreateBurner(accountPublicKey, origin, chainId, mode);
    if (createdBurner.mode !== mode || createdBurner.chainId !== chainId) {
      createdBurner = await this.deps().updateBurner(accountPublicKey, origin, {
        ...(createdBurner.mode !== mode ? { mode } : {}),
        ...(createdBurner.chainId !== chainId ? { chainId } : {}),
        expectedEpoch: createdBurner.epoch,
        expectedAddress: createdBurner.address
      });
    }
    provider.hydrateConnectedBurner(createdBurner);
    await provider.request({ method: 'eth_requestAccounts' });
    if (provider.getChainId() !== chainId) {
      await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: toHex(chainId) }] });
    }
    const burner = provider.getConnectedBurner() ?? createdBurner;
    this.markOriginConnected(accountPublicKey, origin);
    if (isMobile()) {
      const mKey = this.activeMobileSessionId ?? '__default__';
      const existing = this.mobileSessions.get(mKey);
      if (!existing) {
        this.activeMobileSessionId = mKey;
        this.mobileSessions.set(mKey, {
          origin,
          zone: 'public',
          chainId,
          burner
        });
      }
    }
    this.updateTabsForOrigin(
      origin,
      tab => {
        tab.zone = 'public';
        tab.chainId = chainId;
        tab.burner = burner;
      },
      { __shieldEvent: true, event: 'accountsChanged', args: [[burner.address]] }
    );
    return this.buildSnapshot();
  }

  async disconnectTabFromPanel(rawOrigin: string): Promise<ShieldTabStateSnapshot> {
    if (!this.deps().isEnabled()) {
      return createDisabledShieldSnapshot();
    }
    const origin = normalizeShieldOrigin(rawOrigin);
    await this.loadConnectedOrigins();
    const d = this.deps();
    const pk = this.getActiveUnlockedAccount(d);
    if (!pk) {
      return this.buildSnapshot();
    }
    const key = `${pk}::${origin}`;
    const wasConnected = this.connectedOrigins.has(key);
    let wasOneShotBurner: IShieldBurner | null = null;
    const provider = this.providers.get(key);
    if (provider) {
      wasOneShotBurner = provider.getConnectedBurner();
      await provider.request({ method: 'wallet_revokePermissions' }).catch(() => undefined);
    }
    let hadPublicView = wasConnected || Boolean(wasOneShotBurner);
    for (const tab of this.tabsById.values()) {
      if (tab.origin === origin && tab.zone === 'public') {
        hadPublicView = true;
        if (!wasOneShotBurner && tab.burner?.accountPublicKey === pk) {
          wasOneShotBurner = tab.burner;
        }
      }
    }
    for (const mState of this.mobileSessions.values()) {
      if (mState.origin === origin && mState.zone === 'public') {
        hadPublicView = true;
        if (!wasOneShotBurner && mState.burner?.accountPublicKey === pk) {
          wasOneShotBurner = mState.burner;
        }
      }
    }
    if (wasConnected && !wasOneShotBurner) {
      const list = await d.listBurners(pk, false).catch(() => []);
      wasOneShotBurner = list.find(b => b.origin === origin && !b.retiredAt) ?? null;
    }
    if (!hadPublicView) {
      return this.buildSnapshot();
    }
    this.unmarkOriginConnected(pk, origin);
    this.rejectPendingConfirmsForOrigin(origin, pk);
    this.updateTabsForOrigin(
      origin,
      tab => {
        tab.zone = 'private';
        tab.burner = null;
      },
      { __shieldEvent: true, event: 'accountsChanged', args: [[]] }
    );
    if (wasOneShotBurner?.mode === 'oneshot') {
      this.providers.delete(key);
      await d.rotateBurner(pk, origin, wasOneShotBurner.chainId).catch(() => undefined);
    }
    return this.buildSnapshot();
  }

  async switchChainFromPanel(
    accountPublicKey: string,
    rawOrigin: string,
    chainId: number
  ): Promise<ShieldTabStateSnapshot> {
    const d = this.deps();
    if (!d.isEnabled()) {
      throw new ShieldProviderRpcError(4100, 'Burner Shield is disabled');
    }
    const activePk = this.getActiveUnlockedAccount(d);
    if (!activePk || activePk !== accountPublicKey) {
      throw new ShieldProviderRpcError(4100, 'Burner Shield account is locked or inactive');
    }
    const origin = normalizeShieldOrigin(rawOrigin);
    await this.loadConnectedOrigins();
    const provider = this.providerFor(accountPublicKey, origin);
    await this.hydrateProviderIfConnected(accountPublicKey, origin, provider);
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: toHex(chainId) }] });
    const burner = provider.getConnectedBurner();
    this.updateTabsForOrigin(
      origin,
      tab => {
        tab.chainId = chainId;
        if (tab.zone === 'public' && burner) tab.burner = burner;
      },
      { __shieldEvent: true, event: 'chainChanged', args: [toHex(chainId)] }
    );
    return this.buildSnapshot();
  }

  async setModeFromPanel(
    accountPublicKey: string,
    rawOrigin: string,
    mode: ShieldBurnerMode
  ): Promise<ShieldTabStateSnapshot> {
    const d = this.deps();
    if (!d.isEnabled()) {
      throw new ShieldProviderRpcError(4100, 'Burner Shield is disabled');
    }
    const activePk = this.getActiveUnlockedAccount(d);
    if (!activePk || activePk !== accountPublicKey) {
      throw new ShieldProviderRpcError(4100, 'Burner Shield account is locked or inactive');
    }
    const origin = normalizeShieldOrigin(rawOrigin);
    await this.loadConnectedOrigins();
    const updated = await d.updateBurner(accountPublicKey, origin, { mode });
    const key = `${accountPublicKey}::${origin}`;
    if (this.connectedOrigins.has(key)) {
      const existingProvider = this.providers.get(key);
      if (existingProvider?.getConnectedBurner()) {
        existingProvider.hydrateConnectedBurner(updated);
      }
      this.updateTabsForOrigin(origin, tab => {
        if (tab.zone === 'public') {
          tab.burner = updated;
          tab.chainId = updated.chainId;
        }
      });
    }
    return this.buildSnapshot();
  }

  onBurnerRotated(accountPublicKey: string, rawOrigin: string, burner: IShieldBurner): void | Promise<void> {
    if (!this.deps().isEnabled()) return;
    if (!this.sessionHydrated) {
      return this.loadConnectedOrigins().then(() => this.applyBurnerRotated(accountPublicKey, rawOrigin, burner));
    }
    this.applyBurnerRotated(accountPublicKey, rawOrigin, burner);
  }

  private applyBurnerRotated(accountPublicKey: string, rawOrigin: string, burner: IShieldBurner): void {
    const d = this.deps();
    const activePk = this.getActiveUnlockedAccount(d);
    const origin = normalizeShieldOrigin(rawOrigin);
    const key = `${accountPublicKey}::${origin}`;
    this.providers.delete(key);
    if (!activePk || activePk !== accountPublicKey || !this.connectedOrigins.has(key)) {
      return;
    }
    const provider = this.providerFor(accountPublicKey, origin);
    provider.hydrateConnectedBurner(burner);
    this.updateTabsForOrigin(
      origin,
      tab => {
        if (tab.zone === 'public') {
          tab.burner = burner;
          tab.chainId = burner.chainId;
        }
      },
      { __shieldEvent: true, event: 'accountsChanged', args: [[burner.address]] }
    );
  }

  onBurnerUpdated(accountPublicKey: string, rawOrigin: string, burner: IShieldBurner): void | Promise<void> {
    if (!this.deps().isEnabled()) return;
    if (!this.sessionHydrated) {
      return this.loadConnectedOrigins().then(() => this.applyBurnerUpdated(accountPublicKey, rawOrigin, burner));
    }
    this.applyBurnerUpdated(accountPublicKey, rawOrigin, burner);
  }

  private applyBurnerUpdated(accountPublicKey: string, rawOrigin: string, burner: IShieldBurner): void {
    const d = this.deps();
    const activePk = this.getActiveUnlockedAccount(d);
    if (!activePk || activePk !== accountPublicKey) return;
    const origin = normalizeShieldOrigin(rawOrigin);
    const key = `${accountPublicKey}::${origin}`;
    if (!this.connectedOrigins.has(key)) return;
    const existingProvider = this.providers.get(key);
    const prevProviderChainId = existingProvider?.getConnectedBurner()?.chainId;
    if (existingProvider?.getConnectedBurner()) {
      existingProvider.hydrateConnectedBurner(burner);
    }
    let chainChanged = prevProviderChainId !== undefined && prevProviderChainId !== burner.chainId;
    if (!chainChanged) {
      for (const tab of this.tabsById.values()) {
        if (tab.origin === origin && tab.zone === 'public' && tab.chainId !== burner.chainId) {
          chainChanged = true;
          break;
        }
      }
    }
    if (!chainChanged) {
      for (const session of this.mobileSessions.values()) {
        if (session.origin === origin && session.zone === 'public' && session.chainId !== burner.chainId) {
          chainChanged = true;
          break;
        }
      }
    }
    this.updateTabsForOrigin(
      origin,
      tab => {
        if (tab.zone === 'public') {
          tab.burner = burner;
          tab.chainId = burner.chainId;
        }
      },
      chainChanged ? { __shieldEvent: true, event: 'chainChanged', args: [toHex(burner.chainId)] } : undefined
    );
  }

  onBurnerRetired(accountPublicKey: string, rawOrigin: string): void | Promise<void> {
    if (!this.deps().isEnabled()) return;
    if (!this.sessionHydrated) {
      return this.loadConnectedOrigins().then(() => this.applyBurnerRetired(accountPublicKey, rawOrigin));
    }
    this.applyBurnerRetired(accountPublicKey, rawOrigin);
  }

  private applyBurnerRetired(accountPublicKey: string, rawOrigin: string): void {
    const d = this.deps();
    const activePk = this.getActiveUnlockedAccount(d);
    const origin = normalizeShieldOrigin(rawOrigin);
    const key = `${accountPublicKey}::${origin}`;
    this.providers.delete(key);
    const rejectedConfirm = this.rejectPendingConfirmsForOrigin(origin, accountPublicKey);
    if (!activePk || activePk !== accountPublicKey || !this.connectedOrigins.has(key)) {
      if (rejectedConfirm) {
        this.emitSnapshot(this.buildSnapshot());
      }
      return;
    }
    this.unmarkOriginConnected(accountPublicKey, origin);
    this.updateTabsForOrigin(
      origin,
      tab => {
        tab.zone = 'private';
        tab.burner = null;
      },
      { __shieldEvent: true, event: 'accountsChanged', args: [[]] }
    );
  }

  async submitInternalBatch(
    accountPublicKey: string,
    rawOrigin: string,
    chainId: number,
    calls: Array<{ to: Address; value: string; data: Hex }>,
    target?: { siteIndex: number; epoch: number }
  ): Promise<{ jobId: Hex; txHash: Hex }> {
    const d = this.deps();
    if (!d.isEnabled()) {
      throw new ShieldProviderRpcError(4100, 'Burner Shield is disabled');
    }
    const origin = target && rawOrigin.startsWith('recovered://') ? rawOrigin : normalizeShieldOrigin(rawOrigin);
    if (!isShieldSupportedChain(chainId)) {
      throw new ShieldProviderRpcError(4902, `Unsupported Shield chain ${chainId}`);
    }
    const normalizedCalls = calls.map(c => ({
      to: c.to.toLowerCase() as Address,
      value: BigInt(c.value || '0'),
      data: c.data
    }));
    if (target) {
      const previews = await d.previewAddresses(accountPublicKey, target.siteIndex, 1, 1, target.epoch);
      const derivedSlot = previews.find(p => p.siteIndex === target.siteIndex && p.epoch === target.epoch);
      if (!derivedSlot) {
        throw new ShieldProviderRpcError(-32603, 'Could not derive target Shield burner slot address');
      }
      const slotAddress = derivedSlot.address;
      const allBurners = await d.listBurners(accountPublicKey, true).catch(() => []);
      const matched = allBurners.find(b => b.siteIndex === target.siteIndex && b.epoch === target.epoch) ?? null;
      const targetBurner: IShieldBurner = matched
        ? { ...matched, chainId }
        : {
            origin,
            accountPublicKey,
            siteIndex: target.siteIndex,
            epoch: target.epoch,
            retry: 0,
            address: slotAddress,
            mode: 'sticky',
            chainId,
            dirtyApprovals: false,
            activeApprovals: [],
            createdAt: 0,
            lastActiveAt: 0
          };
      let slotBurnerState: IShieldBurner = targetBurner;
      const assertSlotExpected = (expected?: { expectedEpoch?: number; expectedAddress?: Address }) => {
        if (expected?.expectedEpoch !== undefined && expected.expectedEpoch !== slotBurnerState.epoch) {
          throw new Error(
            `Shield burner epoch mismatch: expected ${expected.expectedEpoch}, current ${slotBurnerState.epoch}`
          );
        }
        if (
          expected?.expectedAddress !== undefined &&
          expected.expectedAddress.toLowerCase() !== slotBurnerState.address.toLowerCase()
        ) {
          throw new Error(
            `Shield burner address mismatch: expected ${expected.expectedAddress}, current ${slotBurnerState.address}`
          );
        }
      };
      const slotProvider = createShieldEip1193Provider({
        origin: matched?.origin ?? origin,
        accountPublicKey,
        getBurner: async () => slotBurnerState,
        getOrCreateBurner: async () => slotBurnerState,
        updateBurner: async (_pk, _orig, patch) => {
          assertSlotExpected(patch);
          const nextPatch = { ...patch };
          delete nextPatch.expectedEpoch;
          delete nextPatch.expectedAddress;
          slotBurnerState = { ...slotBurnerState, ...nextPatch };
          return slotBurnerState;
        },
        signEvmOp: (pk, _orig, cid, req, expected) => {
          assertSlotExpected(expected);
          return d.signSlotEvmOp(pk, target.siteIndex, target.epoch, cid, req as RelaySignRequest);
        },
        signPersonalMessage: d.signPersonalMessage,
        signTypedData: d.signTypedData,
        readRpc: d.readRpc,
        confirmAction: async () => ({ approved: true })
      });
      slotProvider.hydrateConnectedBurner(targetBurner);
      return slotProvider.submitInternalBatch(normalizedCalls);
    }

    const list = await d.listBurners(accountPublicKey, false);
    const burner = list.find(b => b.origin === origin && !b.retiredAt) ?? null;
    if (!burner) {
      throw new ShieldProviderRpcError(4100, 'No active Shield burner found for this origin');
    }
    const provider = this.createProvider(accountPublicKey, origin);
    provider.hydrateConnectedBurner(burner);
    if (provider.getChainId() !== chainId) {
      await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: toHex(chainId) }] });
    }
    return provider.submitInternalBatch(normalizedCalls);
  }

  async handlePageRequest(
    rawOrigin: string,
    payload: ShieldPagePayload,
    port?: Runtime.Port,
    _sessionId?: string
  ): Promise<unknown> {
    const d = this.deps();
    if (!d.isEnabled()) {
      return { error: { code: 4100, message: 'Burner Shield is disabled' } };
    }
    const tabId = port?.sender?.tab?.id ?? null;
    const isTopFrame = port?.sender?.frameId === undefined || port.sender.frameId === 0;
    const isMobileSessionCtx = tabId === null && (isMobile() || Boolean(_sessionId));
    const mKey = this.resolveMobileKey(_sessionId);

    let origin: string;
    try {
      origin = normalizeShieldOrigin(rawOrigin);
    } catch {
      if (payload.kind === 'tab-active') {
        if (!isTopFrame) return { __shield: true, ignored: 'subframe' };
        if (payload.visibilityState === 'hidden' || port?.sender?.tab?.active === false) {
          return { __shield: true, ignored: 'inactive' };
        }
        if (tabId !== null && Number.isSafeInteger(tabId) && tabId >= 0) {
          this.bumpTabSeq(tabId);
          this.lastTabActivationSeq += 1;
          this.activeTabId = tabId;
          const prev = this.tabsById.get(tabId);
          this.tabsById.delete(tabId);
          extensionBadgeArbiter.setTabZone(tabId, 'private', true);
          this.cleanupRemovedOrigin(prev);
          this.emitSnapshot(this.buildSnapshot());
        } else if (isMobileSessionCtx) {
          this.bumpMobileSeq(mKey);
          this.lastMobileActivationSeq += 1;
          this.activeMobileSessionId = mKey;
          const prev = this.mobileSessions.get(mKey);
          this.mobileSessions.delete(mKey);
          this.cleanupRemovedOrigin(prev);
          this.emitSnapshot(this.buildSnapshot());
        }
        return { __shield: true, ignored: 'unsupported-origin' };
      }
      return { error: { code: 4100, message: 'Burner Shield is only available on HTTPS or localhost origins' } };
    }

    if (payload.kind === 'tab-active') {
      if (!isTopFrame) return { __shield: true, ignored: 'subframe' };
      if (payload.visibilityState === 'hidden' || port?.sender?.tab?.active === false) {
        return { __shield: true, ignored: 'inactive' };
      }
      if (tabId !== null && Number.isSafeInteger(tabId) && tabId >= 0) {
        const myTabSeq = this.bumpTabSeq(tabId);
        const myActivationSeq = ++this.lastTabActivationSeq;
        await this.loadConnectedOrigins();
        if (this.tabSeqById.get(tabId) !== myTabSeq) {
          return { __shield: true, ignored: 'stale' };
        }
        const pk = d.isUnlocked() ? d.getActiveAccountPublicKey() : null;
        const persistedConnected = Boolean(pk && this.connectedOrigins.has(`${pk}::${origin}`));
        const prev = this.tabsById.get(tabId);
        let resolvedBurner = prev?.origin === origin && prev.burner?.accountPublicKey === pk ? prev.burner : null;
        if (!resolvedBurner && pk) {
          const list = await d.listBurners(pk, false).catch(() => []);
          if (this.tabSeqById.get(tabId) !== myTabSeq) {
            return { __shield: true, ignored: 'stale' };
          }
          resolvedBurner = list.find(b => b.origin === origin && !b.retiredAt) ?? null;
        }
        const isPublic =
          (prev?.origin === origin && prev.zone === 'public') || (persistedConnected && Boolean(resolvedBurner));
        const activeBurner = isPublic ? resolvedBurner : null;
        if (isPublic && activeBurner && pk) {
          this.providerFor(pk, origin).hydrateConnectedBurner(activeBurner);
        }
        const next: TabMetaState = {
          tabId,
          origin,
          title: payload.title,
          favicon: payload.favicon,
          zone: isPublic ? 'public' : 'private',
          chainId:
            activeBurner?.chainId ?? (prev?.origin === origin ? prev.chainId : undefined) ?? SHIELD_DEFAULT_CHAIN_ID,
          burner: activeBurner
        };
        if (this.lastTabActivationSeq === myActivationSeq) {
          this.activeTabId = tabId;
        }
        this.tabsById.set(tabId, next);
        if (prev && prev.origin !== origin) {
          this.cleanupRemovedOrigin(prev);
        }
        extensionBadgeArbiter.setTabZone(tabId, next.zone, this.activeTabId === tabId);
        this.emitSnapshot(this.buildSnapshot());
      } else if (isMobileSessionCtx) {
        const myMobileSeq = this.bumpMobileSeq(mKey);
        const myMobileActivationSeq = ++this.lastMobileActivationSeq;
        await this.loadConnectedOrigins();
        if (this.mobileSeqByKey.get(mKey) !== myMobileSeq) {
          return { __shield: true, ignored: 'stale' };
        }
        if (mKey !== '__default__') {
          this.mobileSessions.delete('__default__');
        }
        const pk = d.isUnlocked() ? d.getActiveAccountPublicKey() : null;
        const persistedConnected = Boolean(pk && this.connectedOrigins.has(`${pk}::${origin}`));
        const prev = this.mobileSessions.get(mKey);
        let resolvedBurner = prev?.origin === origin && prev.burner?.accountPublicKey === pk ? prev.burner : null;
        if (!resolvedBurner && pk) {
          const list = await d.listBurners(pk, false).catch(() => []);
          if (this.mobileSeqByKey.get(mKey) !== myMobileSeq) {
            return { __shield: true, ignored: 'stale' };
          }
          resolvedBurner = list.find(b => b.origin === origin && !b.retiredAt) ?? null;
        }
        const isPublic =
          (prev?.origin === origin && prev.zone === 'public') || (persistedConnected && Boolean(resolvedBurner));
        const activeBurner = isPublic ? resolvedBurner : null;
        if (isPublic && activeBurner && pk) {
          this.providerFor(pk, origin).hydrateConnectedBurner(activeBurner);
        }
        if (this.lastMobileActivationSeq === myMobileActivationSeq) {
          this.activeMobileSessionId = mKey;
        }
        this.mobileSessions.set(mKey, {
          origin,
          title: payload.title,
          favicon: payload.favicon,
          zone: isPublic ? 'public' : 'private',
          chainId:
            activeBurner?.chainId ?? (prev?.origin === origin ? prev.chainId : undefined) ?? SHIELD_DEFAULT_CHAIN_ID,
          burner: activeBurner
        });
        if (prev && prev.origin !== origin) {
          this.cleanupRemovedOrigin(prev);
        }
        this.emitSnapshot(this.buildSnapshot());
      }
      return { __shield: true, ok: true };
    }

    await this.loadConnectedOrigins();

    if (!isTopFrame) {
      return { error: { code: 4100, message: 'Burner Shield is only available in top-level frames' } };
    }

    // RPC request (fast-path bypasses dAppQueue completely!)
    const { method, params } = payload;
    try {
      if (SHIELD_READ_ONLY_RPC_METHODS.has(method)) {
        const tabState = tabId !== null ? this.tabsById.get(tabId) : this.mobileSessions.get(mKey);
        let activeChainId = tabState?.origin === origin ? tabState.chainId : undefined;
        if (activeChainId === undefined) {
          const pk = this.getActiveUnlockedAccount(d);
          if (pk && this.connectedOrigins.has(`${pk}::${origin}`)) {
            const hydrated = await this.hydrateProviderIfConnected(pk, origin, this.providerFor(pk, origin));
            activeChainId = hydrated?.chainId;
          }
        }
        const result = await d.readRpc(activeChainId ?? SHIELD_DEFAULT_CHAIN_ID, method, params ?? []);
        return { result };
      }

      if (!d.isUnlocked()) {
        throw new ShieldProviderRpcError(4100, 'Wallet is locked. Unlock Bread to use Burner Shield.');
      }
      const accountPublicKey = d.getActiveAccountPublicKey();
      if (!accountPublicKey) {
        throw new ShieldProviderRpcError(4100, 'No active Bread account selected.');
      }

      const provider = this.providerFor(accountPublicKey, origin);
      const burnerBefore =
        (await this.hydrateProviderIfConnected(accountPublicKey, origin, provider)) ?? provider.getConnectedBurner();
      const result = await provider.request({ method, params });

      if (method === 'eth_requestAccounts' || method === 'wallet_requestPermissions') {
        const burner = provider.getConnectedBurner();
        this.markOriginConnected(accountPublicKey, origin);
        if (tabId !== null && Number.isSafeInteger(tabId) && tabId >= 0) {
          const existing = this.tabsById.get(tabId);
          if (this.activeTabId === null && port?.sender?.tab?.active !== false) {
            this.lastTabActivationSeq += 1;
            this.activeTabId = tabId;
          }
          this.tabsById.set(tabId, {
            tabId,
            origin,
            title: existing?.title,
            favicon: existing?.favicon,
            zone: 'public',
            chainId: provider.getChainId(),
            burner
          });
          extensionBadgeArbiter.setTabZone(tabId, 'public', tabId === this.activeTabId);
        } else if (isMobileSessionCtx) {
          const existing = this.mobileSessions.get(mKey);
          if (!this.activeMobileSessionId) this.activeMobileSessionId = mKey;
          this.mobileSessions.set(mKey, {
            origin,
            title: existing?.title,
            favicon: existing?.favicon,
            zone: 'public',
            chainId: provider.getChainId(),
            burner
          });
        }
        this.updateTabsForOrigin(
          origin,
          tab => {
            tab.zone = 'public';
            tab.chainId = provider.getChainId();
            tab.burner = burner;
          },
          { __shieldEvent: true, event: 'accountsChanged', args: [burner ? [burner.address] : []] }
        );
      } else if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') {
        const nextChain = provider.getChainId();
        const burner = provider.getConnectedBurner();
        if (isMobileSessionCtx && !this.mobileSessions.has(mKey)) {
          this.mobileSessions.set(mKey, {
            origin,
            zone: burner ? 'public' : 'private',
            chainId: nextChain,
            burner
          });
        }
        this.updateTabsForOrigin(
          origin,
          tab => {
            tab.chainId = nextChain;
            if (burner) tab.burner = burner;
          },
          { __shieldEvent: true, event: 'chainChanged', args: [toHex(nextChain)] }
        );
      } else if (method === 'wallet_revokePermissions') {
        this.unmarkOriginConnected(accountPublicKey, origin);
        this.rejectPendingConfirmsForOrigin(origin, accountPublicKey);
        const burner =
          burnerBefore ?? (tabId !== null ? this.tabsById.get(tabId)?.burner : this.mobileSessions.get(mKey)?.burner);
        if (isMobileSessionCtx && !this.mobileSessions.has(mKey)) {
          this.mobileSessions.set(mKey, {
            origin,
            zone: 'private',
            chainId: provider.getChainId(),
            burner: null
          });
        }
        this.updateTabsForOrigin(
          origin,
          tab => {
            tab.zone = 'private';
            tab.burner = null;
          },
          { __shieldEvent: true, event: 'accountsChanged', args: [[]] }
        );
        if (burner?.mode === 'oneshot') {
          this.providers.delete(`${accountPublicKey}::${origin}`);
          await d.rotateBurner(accountPublicKey, origin, burner.chainId).catch(() => undefined);
        }
      } else if (!FAST_PATH_METHODS.has(method)) {
        // After interactive tx/sign update burner cache in active snapshot.
        const burner = provider.getConnectedBurner();
        if (burner) {
          this.updateTabsForOrigin(origin, tab => {
            if (tab.zone === 'public') {
              tab.burner = burner;
            }
          });
        }
      }

      return { result };
    } catch (err) {
      if (err instanceof ShieldProviderRpcError) {
        return { error: { code: err.code, message: err.message, data: err.data } };
      }
      const message = err instanceof Error ? err.message : 'Burner Shield request failed';
      return { error: { code: 4900, message } };
    }
  }

  resetSession(): void {
    const d = this.deps();
    const enabled = d.isEnabled();
    const hasTrackedState =
      this.tabsById.size > 0 ||
      this.mobileSessions.size > 0 ||
      this.providers.size > 0 ||
      this.connectedOrigins.size > 0 ||
      this.pendingConfirms.size > 0 ||
      this.sessionHydrated ||
      this.pendingOriginDeltas.length > 0;
    if (!enabled && !hasTrackedState) {
      return;
    }
    const publicMobileOrigins = new Set<string>();
    for (const tab of this.tabsById.values()) {
      const wasPublic = tab.zone === 'public';
      tab.zone = 'private';
      tab.burner = null;
      tab.chainId = SHIELD_DEFAULT_CHAIN_ID;
      if (enabled) {
        extensionBadgeArbiter.setTabZone(tab.tabId, 'private', tab.tabId === this.activeTabId);
      } else {
        extensionBadgeArbiter.removeTab(tab.tabId);
      }
      if (wasPublic) {
        void d.sendTabMessage(tab.tabId, { __shieldEvent: true, event: 'accountsChanged', args: [[]] });
      }
    }
    for (const [mKey, mState] of Array.from(this.mobileSessions.entries())) {
      if (mState.zone === 'public') {
        publicMobileOrigins.add(mState.origin);
      }
      if (!isMobile() && mKey === '__default__') {
        this.mobileSessions.delete(mKey);
        if (this.activeMobileSessionId === '__default__') {
          this.activeMobileSessionId = null;
        }
      } else {
        this.mobileSessions.set(mKey, {
          origin: mState.origin,
          title: mState.title,
          favicon: mState.favicon,
          zone: 'private',
          chainId: SHIELD_DEFAULT_CHAIN_ID,
          burner: null
        });
      }
    }
    if (this.webViewSenderFn) {
      for (const origin of publicMobileOrigins) {
        void this.webViewSenderFn(origin, { __shieldEvent: true, event: 'accountsChanged', args: [[]] }).catch(
          () => undefined
        );
      }
    }
    this.providers.clear();
    const hadConnectedOrigins = this.connectedOrigins.size > 0;
    this.connectedOrigins.clear();
    if (!enabled) {
      this.tabsById.clear();
      this.mobileSessions.clear();
      this.activeTabId = null;
      this.activeMobileSessionId = null;
      this.sidePanelOpen = false;
      this.sidePanelPorts.clear();
      this.sessionHydrated = false;
      this.sessionHydrationPromise = null;
      this.sessionHydrationEpoch += 1;
      this.pendingOriginDeltas = [];
      if (hadConnectedOrigins) {
        try {
          const sess = (
            browser as unknown as {
              storage?: {
                session?: {
                  remove?(keys: string | string[]): Promise<void>;
                  set?(items: Record<string, unknown>): Promise<void>;
                };
              };
            }
          )?.storage?.session;
          if (sess && typeof sess.remove === 'function') {
            void sess.remove(SESSION_CONNECTED_KEY).catch(() => undefined);
          } else if (sess && typeof sess.set === 'function') {
            void sess.set({ [SESSION_CONNECTED_KEY]: [] }).catch(() => undefined);
          }
        } catch {
          // Optional in mobile/test runtimes.
        }
      }
    } else {
      if (!this.sessionHydrated) {
        this.pendingOriginDeltas.push({ type: 'reset' });
      }
      this.persistConnectedOrigins();
    }
    for (const p of this.pendingConfirms.values()) {
      clearTimeout(p.timer);
      p.resolve({ approved: false });
    }
    this.pendingConfirms.clear();
    this.emitSnapshot(this.buildSnapshot());
  }

  resetForTests(): void {
    this.activeTabId = null;
    this.sidePanelOpen = false;
    this.sidePanelPorts.clear();
    this.tabSeqById.clear();
    this.mobileSeqByKey.clear();
    this.lastTabActivationSeq = 0;
    this.lastMobileActivationSeq = 0;
    this.mobileSessions.clear();
    this.activeMobileSessionId = null;
    this.webViewSenderFn = null;
    this.tabsById.clear();
    this.providers.clear();
    this.connectedOrigins.clear();
    this.sessionHydrated = false;
    this.sessionHydrationPromise = null;
    this.sessionHydrationEpoch += 1;
    this.pendingOriginDeltas = [];
    for (const p of this.pendingConfirms.values()) clearTimeout(p.timer);
    this.pendingConfirms.clear();
  }
}

export const shieldBackRouter = new ShieldBackRouter();
try {
  Actions.registerShieldResetListener?.(() => shieldBackRouter.resetSession());
} catch {
  // Optional in isolated test environments mocking ./actions.
}
