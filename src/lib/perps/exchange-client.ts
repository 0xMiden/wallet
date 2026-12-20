import BigNumber from 'bignumber.js';
import type { Address, Hex } from 'viem';

import type { AuthPurpose } from 'lib/auth/auth-purpose';
import type { HyperliquidNetwork, HyperliquidWireSignature } from 'lib/miden/perps-key/hyperliquid-digest';
import { getStorageProvider, type StorageProvider } from 'lib/platform/storage-adapter';
import type { PlatformAuthCredential } from 'lib/platform-auth/types';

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
import { isAmbiguousHyperliquidError } from './funding/adapter';
import type { PerpsInfoClient } from './info-client';
import { throwIfAborted, withLinkedSignal, withPerpsMutex } from './lock';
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
  partialErrors?: Array<{ index: number; error: string }>;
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
    toPerp: boolean,
    signal?: AbortSignal
  ) => Promise<unknown>;
  withdraw3: (
    network: HyperliquidNetwork,
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    destination: Address,
    amount: string,
    credential?: string,
    signal?: AbortSignal,
    platformCredential?: PlatformAuthCredential
  ) => Promise<unknown>;
  spotSend: (
    network: HyperliquidNetwork,
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    destination: Address,
    token: string,
    amount: string,
    credential?: string,
    signal?: AbortSignal,
    platformCredential?: PlatformAuthCredential
  ) => Promise<unknown>;
  approveBuilderFee: (
    network: HyperliquidNetwork,
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    builder: Address,
    feeBps: number,
    signal?: AbortSignal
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

  function throwIfExchangeAborted(signal?: AbortSignal): void {
    throwIfAborted(signal, msg => new PerpsError('UNKNOWN', 'perpsErrorUnknown', msg, false));
  }

  async function postExchange(
    body: unknown,
    signal?: AbortSignal,
    onBeforeDispatch?: () => void
  ): Promise<RawExchangeEnvelope> {
    throwIfExchangeAborted(signal);
    const res = await postPerpsJson<RawExchangeEnvelope>(exchangeUrl, body, {
      retryable: false,
      signal,
      fetchImpl: opts.fetchImpl,
      onBeforeFetch: onBeforeDispatch
    });
    if (!res || typeof res !== 'object') {
      throw new PerpsError('UNKNOWN', 'perpsErrorUnknown', 'Malformed exchange response');
    }
    return res;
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
          if (!ensured.approveAgentAction || !ensured.signature || ensured.nonce === undefined) {
            throw new PerpsError('UNKNOWN', 'perpsErrorUnknown', 'Missing approveAgent payload');
          }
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

  async function runLockedUserAction(
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    draft: Parameters<PerpsSignerPort['perpsSignUserAction']>[2],
    signOpts?: { credential?: string; platformCredential?: PlatformAuthCredential; authPurpose?: AuthPurpose },
    outerSignal?: AbortSignal
  ): Promise<RawExchangeEnvelope> {
    throwIfExchangeAborted(outerSignal);
    const hasImmediateCred = signOpts?.credential !== undefined || signOpts?.platformCredential !== undefined;
    const timeoutMs = signOpts?.authPurpose && !hasImmediateCred ? 90_000 : 15_000;
    let dispatched = false;
    try {
      return await withPerpsMutex(
        `perps-tx:${burnerAddress.toLowerCase()}`,
        innerSignal =>
          withLinkedSignal(outerSignal, innerSignal, async signal => {
            throwIfExchangeAborted(signal);
            const signed = await opts.signer.perpsSignUserAction(accountPublicKey, burnerIndex, draft, signOpts);
            const resp = await postExchange(
              {
                action: signed.action,
                nonce: signed.nonce,
                signature: wireSignatureToHexJson(signed.signature)
              },
              signal,
              () => {
                dispatched = true;
              }
            );
            if (resp.status === 'err') throw classifyHyperliquidError(resp.response);
            return resp;
          }),
        timeoutMs
      );
    } catch (err) {
      if (!dispatched && (!(err instanceof PerpsError) || isAmbiguousHyperliquidError(err))) {
        const message = err instanceof Error ? err.message : String(err);
        throw new PerpsError('UNKNOWN', 'perpsErrorUnknown', message, false);
      }
      throw err;
    }
  }

  async function reconcileByCloids(
    user: Address,
    entries: PendingCloidEntry[],
    signal?: AbortSignal
  ): Promise<ExchangeOrderStatusItem[] | null> {
    if (entries.length === 0) return null;
    const minStart = Math.min(...entries.map(e => e.submittedAt)) - 5_000;
    const [openOrders, fills] = await Promise.all([
      opts.infoClient.fetchFrontendOpenOrders(user, signal),
      opts.infoClient.fetchUserFillsByTime(user, Math.max(0, minStart), undefined, signal)
    ]);
    const matchedStatuses: ExchangeOrderStatusItem[] = [];
    for (const entry of entries) {
      const target = entry.cloid.toLowerCase();
      const open = openOrders.find(o => o.cloid?.toLowerCase() === target);
      if (open) {
        matchedStatuses.push({ resting: { oid: open.oid, cloid: open.cloid } });
        continue;
      }
      const matchedFills = fills.filter(f => {
        if (f.cloid?.toLowerCase() !== target) return false;
        const sz = new BigNumber(f.sz);
        const px = new BigNumber(f.px);
        return sz.isFinite() && px.isFinite() && sz.gt(0);
      });
      if (matchedFills.length > 0) {
        const firstFill = matchedFills[0]!;
        let totalSz = new BigNumber(0);
        let totalNotional = new BigNumber(0);
        for (const fill of matchedFills) {
          const sz = new BigNumber(fill.sz);
          totalSz = totalSz.plus(sz);
          totalNotional = totalNotional.plus(sz.times(fill.px));
        }
        matchedStatuses.push({
          filled: {
            totalSz: matchedFills.length === 1 ? firstFill.sz : totalSz.toFixed(),
            avgPx: matchedFills.length === 1 ? firstFill.px : totalNotional.div(totalSz).toFixed(),
            oid: firstFill.oid,
            cloid: firstFill.cloid
          }
        });
      }
    }
    return matchedStatuses.length > 0 ? matchedStatuses : null;
  }

  async function resolveBuilder(
    burnerAddress: Address,
    orders: HyperliquidWireOrder[],
    builder?: { address: Address; feeBps: number } | null,
    signal?: AbortSignal
  ): Promise<{ address: Address; feeBps: number } | null> {
    if (!builder || builder.feeBps <= 0 || orders.some(o => o.r)) return null;
    try {
      const approvedTenths = await opts.infoClient.fetchMaxBuilderFee(burnerAddress, builder.address, signal);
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

        const effectiveBuilder = await resolveBuilder(input.burnerAddress, wireOrders, input.builder, signal);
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
          const partialErrors: Array<{ index: number; error: string }> = [];
          statuses.forEach((s, index) => {
            if (typeof s.error === 'string' && s.error.length > 0) {
              partialErrors.push({ index, error: s.error });
            }
          });
          const hasSucceededLeg = statuses.some(s => Boolean(s.filled || s.resting));
          if (!hasSucceededLeg && partialErrors.length > 0) {
            throw classifyHyperliquidError(partialErrors[0]!.error);
          }
          if (signal.aborted) {
            throwIfAborted(signal);
          }
          await clearPendingCloids(journalEntries.map(e => e.cloid));
          return {
            ok: true,
            reconciled: false,
            statuses,
            ...(partialErrors.length > 0 ? { partialErrors } : {})
          };
        } catch (err) {
          const classified = classifyHyperliquidError(err);
          if (signal.aborted) {
            throw classified;
          }
          if (classified.code === 'NETWORK' || classified.code === 'RATE_LIMITED') {
            try {
              const reconciled = await reconcileByCloids(input.burnerAddress, journalEntries, signal);
              if (signal.aborted) {
                throw classified;
              }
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

    usdClassTransfer(network, accountPublicKey, burnerIndex, burnerAddress, amount, toPerp, signal) {
      const draft = buildUsdClassTransferAction(network, amount, toPerp, getNow());
      return runLockedUserAction(accountPublicKey, burnerIndex, burnerAddress, draft, undefined, signal);
    },

    withdraw3(
      network,
      accountPublicKey,
      burnerIndex,
      burnerAddress,
      destination,
      amount,
      credential,
      signal,
      platformCredential
    ) {
      const draft = buildWithdraw3Action(network, destination, amount, getNow());
      return runLockedUserAction(
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        draft,
        {
          credential,
          ...(platformCredential !== undefined ? { platformCredential } : {}),
          authPurpose: 'perps-withdraw'
        },
        signal
      );
    },

    spotSend(
      network,
      accountPublicKey,
      burnerIndex,
      burnerAddress,
      destination,
      token,
      amount,
      credential,
      signal,
      platformCredential
    ) {
      const draft = buildSpotSendAction(network, destination, token, amount, getNow());
      return runLockedUserAction(
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        draft,
        {
          credential,
          ...(platformCredential !== undefined ? { platformCredential } : {}),
          authPurpose: 'perps-spot-send'
        },
        signal
      );
    },

    approveBuilderFee(network, accountPublicKey, burnerIndex, burnerAddress, builder, feeBps, signal) {
      const draft = buildApproveBuilderFeeAction(network, builder, feeBps, getNow());
      return runLockedUserAction(accountPublicKey, burnerIndex, burnerAddress, draft, undefined, signal);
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
