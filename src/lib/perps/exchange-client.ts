import type { Address, Hex } from 'viem';

import type { AuthPurpose } from 'lib/auth/auth-purpose';
import type { HyperliquidNetwork, HyperliquidWireSignature } from 'lib/miden/perps-key/hyperliquid-digest';
import { getStorageProvider, type StorageProvider } from 'lib/platform/storage-adapter';

import {
  buildApproveBuilderFeeAction,
  buildCancelAction,
  buildCancelByCloidAction,
  buildOrderAction,
  buildOrderWire,
  buildSpotSendAction,
  buildUpdateIsolatedMarginAction,
  buildUpdateLeverageAction,
  buildUsdClassTransferAction,
  buildWithdraw3Action,
  generatePerpsCloid,
  type HyperliquidOrderGrouping,
  type HyperliquidWireOrder,
  type HyperliquidWireOrderType
} from './canonicalize';
import { PERPS_PENDING_CLOID_TTL_MS, PERPS_PENDING_CLOIDS_STORAGE_KEY } from './config';
import { classifyHyperliquidError, PerpsError } from './errors';
import type { PerpsInfoClient } from './info-client';
import { withPerpsMutex } from './lock';
import type { PerpsSignerPort } from './signing';
import { postPerpsJson } from './transport';

export interface PendingCloidEntry {
  cloid: Hex;
  coin: string;
  asset: number;
  user: Address;
  submittedAt: number;
}

export interface PlaceOrderLegInput {
  asset: number;
  coin: string;
  isBuy: boolean;
  price: string;
  size: string;
  reduceOnly: boolean;
  orderType: HyperliquidWireOrderType;
  cloid?: Hex;
}

export interface PlaceOrderInput {
  accountPublicKey: string;
  burnerIndex: number;
  burnerAddress: Address;
  orders: PlaceOrderLegInput[];
  grouping?: HyperliquidOrderGrouping;
  builder?: { address: Address; feeBps: number } | null;
}

export interface ExchangeOrderStatusItem {
  resting?: { oid: number; cloid?: Hex };
  filled?: { totalSz: string; avgPx: string; oid: number; cloid?: Hex };
  error?: string;
}

export interface ExchangeOrderResult {
  ok: true;
  reconciled: boolean;
  statuses: ExchangeOrderStatusItem[];
}

interface RawExchangeEnvelope {
  status: 'ok' | 'err';
  response:
    | string
    | {
        type: string;
        data?: { statuses?: ExchangeOrderStatusItem[] };
      };
}

function wireSignatureToHexJson(sig: HyperliquidWireSignature) {
  return { r: sig.r, s: sig.s, v: sig.v };
}

function isAgentMissingError(message: string): boolean {
  const lc = message.toLowerCase();
  return lc.includes('user or api wallet does not exist') || lc.includes('agent_not_initialized');
}

export interface PerpsExchangeClient {
  ensureAgentApproved: (
    accountPublicKey: string,
    burnerIndex: number,
    opts?: { forceRotate?: boolean }
  ) => Promise<Address>;
  placeOrder: (input: PlaceOrderInput) => Promise<ExchangeOrderResult>;
  cancelOrders: (
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    cancels: Array<{ asset: number; oid: number }>
  ) => Promise<unknown>;
  cancelByCloid: (
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    cancels: Array<{ asset: number; cloid: Hex }>
  ) => Promise<unknown>;
  updateLeverage: (
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    asset: number,
    isCross: boolean,
    leverage: number
  ) => Promise<unknown>;
  updateIsolatedMargin: (
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    asset: number,
    isBuy: boolean,
    ntliMicroUsd: number
  ) => Promise<unknown>;
  usdClassTransfer: (
    network: HyperliquidNetwork,
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    amount: string,
    toPerp: boolean
  ) => Promise<unknown>;
  withdraw3: (
    network: HyperliquidNetwork,
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    destination: Address,
    amount: string,
    credential?: string
  ) => Promise<unknown>;
  spotSend: (
    network: HyperliquidNetwork,
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    destination: Address,
    token: string,
    amount: string,
    credential?: string
  ) => Promise<unknown>;
  approveBuilderFee: (
    network: HyperliquidNetwork,
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    builder: Address,
    feeBps: number
  ) => Promise<unknown>;
  reconcilePendingOrders: (user: Address) => Promise<{ matched: Hex[]; remaining: number }>;
}

export function buildPerpsExchangeClient(opts: {
  apiUrl: string;
  infoClient: PerpsInfoClient;
  signer: PerpsSignerPort;
  storage?: StorageProvider;
  fetchImpl?: typeof fetch;
  getNow?: () => number;
}): PerpsExchangeClient {
  const exchangeUrl = `${opts.apiUrl.replace(/\/$/, '')}/exchange`;
  const storage = opts.storage ?? getStorageProvider();
  const getNow = opts.getNow ?? (() => Date.now());
  const inFlightReconcileOrders = new Map<string, Promise<{ matched: Hex[]; remaining: number }>>();

  async function readPendingJournal(): Promise<PendingCloidEntry[]> {
    try {
      const raw = await storage.get([PERPS_PENDING_CLOIDS_STORAGE_KEY]);
      const val = raw?.[PERPS_PENDING_CLOIDS_STORAGE_KEY];
      return Array.isArray(val) ? (val as PendingCloidEntry[]) : [];
    } catch {
      return [];
    }
  }

  async function writePendingJournal(entries: PendingCloidEntry[]): Promise<void> {
    try {
      if (entries.length === 0) {
        await storage.remove([PERPS_PENDING_CLOIDS_STORAGE_KEY]);
      } else {
        await storage.set({ [PERPS_PENDING_CLOIDS_STORAGE_KEY]: entries });
      }
    } catch {
      // Best-effort persistence in constrained environments
    }
  }

  function extractMatchedCloids(statuses: ExchangeOrderStatusItem[] | null | undefined): Hex[] {
    return (statuses ?? []).map(m => m.resting?.cloid ?? m.filled?.cloid).filter((c): c is Hex => Boolean(c));
  }

  async function clearPendingCloidsInner(cloids: Hex[]): Promise<number> {
    const drop = new Set(cloids.map(c => c.toLowerCase()));
    const existing = await readPendingJournal();
    const kept = existing.filter(e => !drop.has(e.cloid.toLowerCase()));
    await writePendingJournal(kept);
    return kept.length;
  }

  async function addPendingCloids(newEntries: PendingCloidEntry[]): Promise<void> {
    return withPerpsMutex('perps-cloid-journal', async () => {
      const existing = await readPendingJournal();
      const map = new Map(existing.map(e => [e.cloid, e]));
      for (const e of newEntries) map.set(e.cloid, e);
      await writePendingJournal(Array.from(map.values()));
    });
  }

  async function clearPendingCloids(cloids: Hex[]): Promise<void> {
    await withPerpsMutex('perps-cloid-journal', () => clearPendingCloidsInner(cloids));
  }

  async function postExchange(body: unknown, signal?: AbortSignal): Promise<RawExchangeEnvelope> {
    throwIfAborted(signal);
    const res = await postPerpsJson<RawExchangeEnvelope>(exchangeUrl, body, {
      retryable: false,
      signal,
      fetchImpl: opts.fetchImpl
    });
    if (!res || typeof res !== 'object') {
      throw new PerpsError('UNKNOWN', 'perpsErrorUnknown', 'Malformed exchange response');
    }
    return res;
  }

  function throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    const reason = signal.reason;
    const message =
      reason instanceof Error
        ? reason.message
        : typeof reason === 'string' && reason.length > 0
          ? reason
          : 'Request aborted';
    throw new PerpsError('NETWORK', 'perpsErrorNetwork', message, true);
  }

  function withLinkedSignal<T>(
    outerSignal: AbortSignal | undefined,
    innerSignal: AbortSignal,
    fn: (linkedSignal: AbortSignal) => Promise<T>
  ): Promise<T> {
    if (!outerSignal) return fn(innerSignal);
    const controller = new AbortController();
    const abortFrom = (source: AbortSignal) => {
      if (!controller.signal.aborted) {
        controller.abort(source.reason);
      }
    };
    if (outerSignal.aborted) abortFrom(outerSignal);
    if (innerSignal.aborted) abortFrom(innerSignal);
    const onOuterAbort = () => abortFrom(outerSignal);
    const onInnerAbort = () => abortFrom(innerSignal);
    if (!controller.signal.aborted) {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      innerSignal.addEventListener('abort', onInnerAbort, { once: true });
    }
    return fn(controller.signal).finally(() => {
      outerSignal.removeEventListener('abort', onOuterAbort);
      innerSignal.removeEventListener('abort', onInnerAbort);
    });
  }

  async function ensureAgentApprovedInner(
    accountPublicKey: string,
    burnerIndex: number,
    options?: { forceRotate?: boolean },
    outerSignal?: AbortSignal
  ): Promise<Address> {
    return withPerpsMutex(`perps-agent:${accountPublicKey}:${burnerIndex}`, innerSignal =>
      withLinkedSignal(outerSignal, innerSignal, async signal => {
        throwIfAborted(signal);
        const ensured = await opts.signer.perpsEnsureAgent(accountPublicKey, burnerIndex, options);
        if (!ensured.alreadyApproved) {
          const resp = await postExchange(
            {
              action: ensured.approveAgentAction,
              nonce: ensured.nonce,
              signature: wireSignatureToHexJson(ensured.signature)
            },
            signal
          );
          if (resp.status === 'err') {
            throw classifyHyperliquidError(resp.response);
          }
          await opts.signer.perpsMarkAgentApproved(accountPublicKey, burnerIndex, ensured.agentAddress);
        }
        return ensured.agentAddress;
      })
    );
  }

  async function signAndPostL1(
    accountPublicKey: string,
    burnerIndex: number,
    action: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<RawExchangeEnvelope> {
    throwIfAborted(signal);
    const signed = await opts.signer.perpsSignL1Action(accountPublicKey, burnerIndex, action);
    return postExchange(
      {
        action,
        nonce: signed.nonce,
        signature: wireSignatureToHexJson(signed.signature)
      },
      signal
    );
  }

  async function sendL1WithAgentRecovery(
    accountPublicKey: string,
    burnerIndex: number,
    action: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<RawExchangeEnvelope> {
    await ensureAgentApprovedInner(accountPublicKey, burnerIndex, undefined, signal);
    const resp = await signAndPostL1(accountPublicKey, burnerIndex, action, signal);
    if (resp.status === 'err' && typeof resp.response === 'string' && isAgentMissingError(resp.response)) {
      await ensureAgentApprovedInner(accountPublicKey, burnerIndex, { forceRotate: true }, signal);
      const retryResp = await signAndPostL1(accountPublicKey, burnerIndex, action, signal);
      if (retryResp.status === 'err') {
        throw classifyHyperliquidError(retryResp.response);
      }
      return retryResp;
    }
    if (resp.status === 'err') {
      throw classifyHyperliquidError(resp.response);
    }
    return resp;
  }

  function runLockedL1(
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    action: unknown
  ): Promise<RawExchangeEnvelope> {
    return withPerpsMutex(`perps-tx:${burnerAddress.toLowerCase()}`, signal =>
      sendL1WithAgentRecovery(accountPublicKey, burnerIndex, action as Record<string, unknown>, signal)
    );
  }

  function runLockedUserAction(
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    draft: Parameters<PerpsSignerPort['perpsSignUserAction']>[2],
    signOpts?: { credential?: string; authPurpose?: AuthPurpose }
  ): Promise<RawExchangeEnvelope> {
    return withPerpsMutex(`perps-tx:${burnerAddress.toLowerCase()}`, async signal => {
      throwIfAborted(signal);
      const signed = await opts.signer.perpsSignUserAction(accountPublicKey, burnerIndex, draft, signOpts);
      const resp = await postExchange(
        {
          action: signed.action,
          nonce: signed.nonce,
          signature: wireSignatureToHexJson(signed.signature)
        },
        signal
      );
      if (resp.status === 'err') throw classifyHyperliquidError(resp.response);
      return resp;
    });
  }

  async function reconcileByCloids(
    user: Address,
    entries: PendingCloidEntry[]
  ): Promise<ExchangeOrderStatusItem[] | null> {
    if (entries.length === 0) return null;
    const minStart = Math.min(...entries.map(e => e.submittedAt)) - 5_000;
    const [openOrders, fills] = await Promise.all([
      opts.infoClient.fetchFrontendOpenOrders(user),
      opts.infoClient.fetchUserFillsByTime(user, Math.max(0, minStart))
    ]);
    const matchedStatuses: ExchangeOrderStatusItem[] = [];
    for (const entry of entries) {
      const target = entry.cloid.toLowerCase();
      const open = openOrders.find(o => o.cloid?.toLowerCase() === target);
      if (open) {
        matchedStatuses.push({ resting: { oid: open.oid, cloid: open.cloid } });
        continue;
      }
      const fill = fills.find(f => f.cloid?.toLowerCase() === target);
      if (fill) {
        matchedStatuses.push({
          filled: { totalSz: fill.sz, avgPx: fill.px, oid: fill.oid, cloid: fill.cloid }
        });
      }
    }
    return matchedStatuses.length > 0 ? matchedStatuses : null;
  }

  async function resolveBuilder(
    burnerAddress: Address,
    orders: HyperliquidWireOrder[],
    builder?: { address: Address; feeBps: number } | null
  ): Promise<{ address: Address; feeBps: number } | null> {
    if (!builder || builder.feeBps <= 0 || orders.some(o => o.r)) return null;
    try {
      const approvedTenths = await opts.infoClient.fetchMaxBuilderFee(burnerAddress, builder.address);
      if (approvedTenths >= Math.round(builder.feeBps * 10)) {
        return builder;
      }
    } catch {
      // Never block order placement if maxBuilderFee check fails: omit builder safely
    }
    return null;
  }

  return {
    ensureAgentApproved(accountPublicKey, burnerIndex, options) {
      return ensureAgentApprovedInner(accountPublicKey, burnerIndex, options);
    },

    async placeOrder(input) {
      return withPerpsMutex(`perps-tx:${input.burnerAddress.toLowerCase()}`, async signal => {
        const wireOrders: HyperliquidWireOrder[] = input.orders.map(leg =>
          buildOrderWire({
            asset: leg.asset,
            isBuy: leg.isBuy,
            price: leg.price,
            size: leg.size,
            reduceOnly: leg.reduceOnly,
            orderType: leg.orderType,
            cloid: leg.cloid ?? generatePerpsCloid()
          })
        );
        const now = getNow();
        const journalEntries: PendingCloidEntry[] = wireOrders.map((w, idx) => ({
          cloid: w.c!,
          coin: input.orders[idx]!.coin,
          asset: w.a,
          user: input.burnerAddress.toLowerCase() as Address,
          submittedAt: now
        }));

        const effectiveBuilder = await resolveBuilder(input.burnerAddress, wireOrders, input.builder);
        throwIfAborted(signal);
        const action = buildOrderAction({
          orders: wireOrders,
          grouping: input.grouping ?? 'na',
          builder: effectiveBuilder
        });

        await addPendingCloids(journalEntries);
        try {
          const resp = await sendL1WithAgentRecovery(
            input.accountPublicKey,
            input.burnerIndex,
            action as unknown as Record<string, unknown>,
            signal
          );
          const statuses = typeof resp.response === 'object' ? (resp.response.data?.statuses ?? []) : [];
          const firstError = statuses.find(s => typeof s.error === 'string' && s.error.length > 0)?.error;
          if (firstError) {
            throw classifyHyperliquidError(firstError);
          }
          await clearPendingCloids(journalEntries.map(e => e.cloid));
          return { ok: true, reconciled: false, statuses };
        } catch (err) {
          const classified = classifyHyperliquidError(err);
          if (signal.aborted) {
            throw classified;
          }
          if (classified.code === 'NETWORK' || classified.code === 'RATE_LIMITED') {
            try {
              const reconciled = await reconcileByCloids(input.burnerAddress, journalEntries);
              if (reconciled) {
                const matchedCloids = extractMatchedCloids(reconciled);
                if (matchedCloids.length > 0) {
                  await clearPendingCloids(matchedCloids);
                }
                return { ok: true, reconciled: true, statuses: reconciled };
              }
            } catch {
              // Fall through to surface original network error
            }
            throw classified;
          }
          await clearPendingCloids(journalEntries.map(e => e.cloid));
          throw classified;
        }
      });
    },

    cancelOrders(accountPublicKey, burnerIndex, burnerAddress, cancels) {
      return runLockedL1(accountPublicKey, burnerIndex, burnerAddress, buildCancelAction(cancels));
    },

    cancelByCloid(accountPublicKey, burnerIndex, burnerAddress, cancels) {
      return runLockedL1(accountPublicKey, burnerIndex, burnerAddress, buildCancelByCloidAction(cancels));
    },

    updateLeverage(accountPublicKey, burnerIndex, burnerAddress, asset, isCross, leverage) {
      return runLockedL1(
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        buildUpdateLeverageAction(asset, isCross, leverage)
      );
    },

    updateIsolatedMargin(accountPublicKey, burnerIndex, burnerAddress, asset, isBuy, ntliMicroUsd) {
      return runLockedL1(
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        buildUpdateIsolatedMarginAction(asset, isBuy, ntliMicroUsd)
      );
    },

    usdClassTransfer(network, accountPublicKey, burnerIndex, burnerAddress, amount, toPerp) {
      const draft = buildUsdClassTransferAction(network, amount, toPerp, getNow());
      return runLockedUserAction(accountPublicKey, burnerIndex, burnerAddress, draft);
    },

    withdraw3(network, accountPublicKey, burnerIndex, burnerAddress, destination, amount, credential) {
      const draft = buildWithdraw3Action(network, destination, amount, getNow());
      return runLockedUserAction(accountPublicKey, burnerIndex, burnerAddress, draft, {
        credential,
        authPurpose: 'perps-withdraw'
      });
    },

    spotSend(network, accountPublicKey, burnerIndex, burnerAddress, destination, token, amount, credential) {
      const draft = buildSpotSendAction(network, destination, token, amount, getNow());
      return runLockedUserAction(accountPublicKey, burnerIndex, burnerAddress, draft, {
        credential,
        authPurpose: 'perps-spot-send'
      });
    },

    approveBuilderFee(network, accountPublicKey, burnerIndex, burnerAddress, builder, feeBps) {
      const draft = buildApproveBuilderFeeAction(network, builder, feeBps, getNow());
      return runLockedUserAction(accountPublicKey, burnerIndex, burnerAddress, draft);
    },

    reconcilePendingOrders(user) {
      const targetUser = user.toLowerCase();
      const existing = inFlightReconcileOrders.get(targetUser);
      if (existing) return existing;

      const promise = (async () => {
        const snapshot = await withPerpsMutex('perps-cloid-journal', async () => {
          const all = await readPendingJournal();
          const mine = all.filter(e => e.user.toLowerCase() === targetUser);
          return { mine, totalCount: all.length };
        });
        if (snapshot.mine.length === 0) {
          return { matched: [], remaining: snapshot.totalCount };
        }
        const matched = await reconcileByCloids(user, snapshot.mine);
        const matchedCloids = extractMatchedCloids(matched);
        const matchedSet = new Set(matchedCloids.map(c => c.toLowerCase()));
        const pollAt = getNow();
        const expiredCheckedCloids = snapshot.mine
          .filter(
            entry =>
              !matchedSet.has(entry.cloid.toLowerCase()) && pollAt - entry.submittedAt >= PERPS_PENDING_CLOID_TTL_MS
          )
          .map(entry => entry.cloid);
        const toPrune = [...matchedCloids, ...expiredCheckedCloids];
        const remaining = await withPerpsMutex('perps-cloid-journal', async () =>
          toPrune.length > 0 ? clearPendingCloidsInner(toPrune) : (await readPendingJournal()).length
        );
        return { matched: matchedCloids, remaining };
      })().finally(() => {
        if (inFlightReconcileOrders.get(targetUser) === promise) {
          inFlightReconcileOrders.delete(targetUser);
        }
      });

      inFlightReconcileOrders.set(targetUser, promise);
      return promise;
    }
  };
}
