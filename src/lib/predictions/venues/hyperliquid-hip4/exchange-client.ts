import type { Address, Hex } from 'viem';

import type { HyperliquidNetwork, HyperliquidWireSignature } from 'lib/miden/perps-key/hyperliquid-digest';
import {
  buildApproveBuilderFeeAction,
  buildCancelAction,
  buildOrderAction,
  buildOrderWire,
  buildSpotSendAction,
  buildUsdClassTransferAction,
  buildWithdraw3Action,
  generatePerpsCloid,
  type HyperliquidOrderAction,
  type HyperliquidWireOrder
} from 'lib/perps/canonicalize';
import type { ExchangeOrderResult, ExchangeOrderStatusItem, PendingCloidEntry } from 'lib/perps/exchange-client';
import { throwIfAborted, withLinkedSignal, withPerpsMutex } from 'lib/perps/lock';
import { postPerpsJson } from 'lib/perps/transport';
import { getStorageProvider, type StorageProvider } from 'lib/platform/storage-adapter';
import type { PlatformAuthCredential } from 'lib/platform-auth/types';
import { PREDICTIONS_PENDING_CLOIDS_STORAGE_KEY, PREDICTIONS_PENDING_CLOID_TTL_MS } from 'lib/predictions/config';
import { classifyPredictionsError, PredictionsError } from 'lib/predictions/errors';
import { isAmbiguousHyperliquidError } from 'lib/predictions/funding/adapter';
import { quantizeOutcomePrice, quantizeOutcomeShares } from 'lib/predictions/precision';
import type { PredictionsSignerPort } from 'lib/predictions/signing';
import type { CancelPredictionOrderInput, PlacePredictionOrderInput } from 'lib/predictions/venue';
import { classifyError } from 'lib/telemetry';
import { reportOperation } from 'lib/telemetry/report-operation';
import type { UserErrorId } from 'lib/telemetry/user-visible-error-contract';

import { encodeOutcome, outcomeAssetId, outcomeCoin } from './encoding';
import type { Hip4InfoClient } from './info-client';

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

function extractExchangeErrorDetail(response: unknown, fallback: string): string {
  if (typeof response === 'string' && response.trim().length > 0) return response;
  if (response && typeof response === 'object') {
    try {
      return JSON.stringify(response);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function isAgentMissingError(message: string): boolean {
  const lc = message.toLowerCase();
  return lc.includes('user or api wallet does not exist') || lc.includes('agent_not_initialized');
}

function normalizeLockedExchangeError(
  err: unknown,
  dispatched: boolean,
  fallbackErrKey: UserErrorId
): PredictionsError {
  const classified = classifyPredictionsError(err, fallbackErrKey);
  if (
    !dispatched &&
    classified.code !== 'RATE_LIMITED' &&
    (classified.code === 'NETWORK' || isAmbiguousHyperliquidError(err))
  ) {
    const detail = err instanceof Error ? err.message : String(err ?? 'Pre-dispatch failure');
    return new PredictionsError('UNKNOWN', fallbackErrKey, detail, false, detail);
  }
  return classified;
}

/**
 * Resolves builder attribution for HIP-4 L1 orders, omitting `builder` strictly whenever
 * `closeOnly === true` or ANY leg in `orders` is a sell (`!o.b`).
 */
export function resolvePredictionsBuilder(
  orders: Pick<HyperliquidWireOrder, 'b'>[],
  builder: { address: Address; feeBps: number } | null | undefined,
  closeOnly: boolean
): { address: Address; feeBps: number } | null {
  if (closeOnly) return null;
  if (!builder || !Number.isFinite(builder.feeBps) || builder.feeBps <= 0) return null;
  if (orders.some(o => !o.b)) return null;
  return builder;
}

/**
 * Constructs a HIP-4 L1 `order` action enforcing `r: false` and `grouping: 'na'`,
 * plus strict Close-Only / sell builder omission.
 */
export function buildPredictionsOrderAction(input: PlacePredictionOrderInput): HyperliquidOrderAction {
  const enc = encodeOutcome(input.outcomeId, input.side);
  const wire = buildOrderWire({
    asset: outcomeAssetId(enc),
    isBuy: input.isBuy,
    price: quantizeOutcomePrice(input.price, input.isBuy ? 'up' : 'down'),
    size: quantizeOutcomeShares(input.shares),
    reduceOnly: false,
    orderType: { limit: { tif: input.tif } },
    cloid: input.cloid
  });
  const builder = resolvePredictionsBuilder([wire], input.builder, input.closeOnly);
  return buildOrderAction({
    orders: [wire],
    grouping: 'na',
    builder
  });
}

type PendingPredictionOrder = PendingCloidEntry & { network?: HyperliquidNetwork };

export interface Hip4ExchangeClient {
  ensureAgentApproved: (
    accountPublicKey: string,
    burnerIndex: number,
    opts?: { forceRotate?: boolean }
  ) => Promise<Address>;
  placeOrder: (input: PlacePredictionOrderInput) => Promise<ExchangeOrderResult>;
  cancelOrders: (input: CancelPredictionOrderInput) => Promise<ExchangeOrderStatusItem[]>;
  usdClassTransfer: (
    network: HyperliquidNetwork,
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    amount: string,
    toPerp: boolean,
    signal?: AbortSignal
  ) => Promise<void>;
  withdraw3: (
    network: HyperliquidNetwork,
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    amount: string,
    credential?: string,
    signal?: AbortSignal,
    platformCredential?: PlatformAuthCredential
  ) => Promise<void>;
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
  ) => Promise<void>;
  approveBuilderFee: (
    network: HyperliquidNetwork,
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    builder: Address,
    feeBps: number,
    signal?: AbortSignal
  ) => Promise<void>;
  reconcilePendingOrders?: (user: Address) => Promise<{ matched: Hex[]; remaining: number }>;
  clearCache: () => void;
}

export function buildHip4ExchangeClient(opts: {
  apiUrl: string;
  network?: HyperliquidNetwork;
  signer: PredictionsSignerPort;
  infoClient: Hip4InfoClient;
  fetchImpl?: typeof fetch;
  storage?: StorageProvider;
  now?: () => number;
}): Hip4ExchangeClient {
  const exchangeUrl = `${opts.apiUrl.replace(/\/$/, '')}/exchange`;
  const storage = opts.storage ?? getStorageProvider();
  const getNow = opts.now ?? (() => Date.now());
  const approvedAgentCache = new Map<string, Address>();
  const inFlightReconcileOrders = new Map<string, Promise<{ matched: Hex[]; remaining: number }>>();

  const postExchange = async (
    body: unknown,
    signal?: AbortSignal,
    onBeforeFetch?: () => void
  ): Promise<RawExchangeEnvelope> => {
    const env = await postPerpsJson<RawExchangeEnvelope>(exchangeUrl, body, {
      retryable: false,
      signal,
      onBeforeFetch,
      fetchImpl: opts.fetchImpl
    });
    if (!env || typeof env !== 'object') {
      throw new Error('Invalid Hyperliquid exchange response');
    }
    return env;
  };

  const matchesNetwork = (entry: PendingPredictionOrder) =>
    entry.network === undefined || opts.network === undefined || entry.network === opts.network;

  async function readPendingJournal(): Promise<PendingPredictionOrder[]> {
    const existingMap = await storage.get([PREDICTIONS_PENDING_CLOIDS_STORAGE_KEY]);
    const raw = existingMap?.[PREDICTIONS_PENDING_CLOIDS_STORAGE_KEY];
    if (raw === undefined) return [];
    if (
      !Array.isArray(raw) ||
      !raw.every(
        entry =>
          entry &&
          typeof entry.cloid === 'string' &&
          typeof entry.user === 'string' &&
          Number.isFinite(entry.submittedAt) &&
          (entry.network === undefined || entry.network === 'mainnet' || entry.network === 'testnet')
      )
    ) {
      throw new Error('Stored Predictions order journal is invalid');
    }
    return raw;
  }

  async function reservePendingOrder(entry: PendingPredictionOrder): Promise<void> {
    await withPerpsMutex('predictions-cloid-journal', async () => {
      const now = getNow();
      const pending = (await readPendingJournal()).filter(e => now - e.submittedAt < PREDICTIONS_PENDING_CLOID_TTL_MS);
      if (pending.some(e => matchesNetwork(e) && e.user.toLowerCase() === entry.user.toLowerCase())) {
        throw new PredictionsError(
          'UNKNOWN',
          'predictionsOrderSubmitFailed',
          'A previous order for this burner is still pending'
        );
      }
      await storage.set({ [PREDICTIONS_PENDING_CLOIDS_STORAGE_KEY]: [...pending, entry] });
    });
  }

  async function clearPendingCloidsInner(cloids: Hex[]): Promise<number> {
    const removeSet = new Set(cloids.map(c => c.toLowerCase()));
    const existing = await readPendingJournal();
    const kept = existing.filter(e => !matchesNetwork(e) || !removeSet.has(e.cloid.toLowerCase()));
    await storage.set({ [PREDICTIONS_PENDING_CLOIDS_STORAGE_KEY]: kept });
    return kept.length;
  }

  async function clearPendingCloids(cloids: Hex[]): Promise<void> {
    if (cloids.length === 0) return;
    await withPerpsMutex('predictions-cloid-journal', () => clearPendingCloidsInner(cloids)).catch(() => {
      // Losing the cleanup must not replace a definitive exchange result.
    });
  }

  async function ensureAgentApprovedInternal(
    accountPublicKey: string,
    burnerIndex: number,
    forceRotate = false,
    signal?: AbortSignal
  ): Promise<Address> {
    return withPerpsMutex(`predictions-agent:${accountPublicKey.toLowerCase()}:${burnerIndex}`, async lockSignal =>
      withLinkedSignal(signal, lockSignal, async effSignal => {
        const preDispatchAbort = (msg: string) =>
          new PredictionsError('UNKNOWN', 'predictionsOrderSubmitFailed', msg, false, msg);
        throwIfAborted(effSignal, preDispatchAbort);
        const cacheKey = `${accountPublicKey.toLowerCase()}:${burnerIndex}`;
        if (!forceRotate) {
          const cached = approvedAgentCache.get(cacheKey);
          if (cached) return cached;
        }

        const ensured = await opts.signer.predictionsEnsureAgent(accountPublicKey, burnerIndex, {
          forceRotate
        });
        throwIfAborted(effSignal, preDispatchAbort);
        if (ensured.alreadyApproved) {
          approvedAgentCache.set(cacheKey, ensured.agentAddress);
          return ensured.agentAddress;
        }
        if (!ensured.approveAgentAction || !ensured.signature || ensured.nonce === undefined) {
          throw new PredictionsError(
            'UNKNOWN',
            'predictionsOrderSubmitFailed',
            'Missing approveAgent payload',
            false,
            'Missing approveAgent payload'
          );
        }

        const env = await postExchange(
          {
            action: ensured.approveAgentAction,
            nonce: ensured.nonce,
            signature: wireSignatureToHexJson(ensured.signature)
          },
          effSignal
        );
        if (env.status !== 'ok') {
          throw classifyPredictionsError(
            extractExchangeErrorDetail(env.response, 'Agent approval rejected'),
            'predictionsOrderSubmitFailed'
          );
        }
        await opts.signer.predictionsMarkAgentApproved(accountPublicKey, burnerIndex, ensured.agentAddress);
        approvedAgentCache.set(cacheKey, ensured.agentAddress);
        return ensured.agentAddress;
      })
    );
  }

  async function runLockedL1(
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    action: Record<string, unknown>,
    fallbackErrKey: 'predictionsOrderSubmitFailed' | 'predictionsCancelOrderFailed',
    signal?: AbortSignal,
    onDispatchState?: (dispatched: boolean) => void
  ): Promise<ExchangeOrderStatusItem[]> {
    const preDispatchAbort = (msg: string) => new PredictionsError('UNKNOWN', fallbackErrKey, msg, false, msg);
    let dispatched = false;

    try {
      return await withPerpsMutex(`predictions-tx:${burnerAddress.toLowerCase()}`, async lockSignal => {
        return withLinkedSignal(signal, lockSignal, async effSignal => {
          const executeOnce = async (forceRotateAgent: boolean): Promise<ExchangeOrderStatusItem[]> => {
            dispatched = false;
            onDispatchState?.(false);
            throwIfAborted(effSignal, preDispatchAbort);
            await ensureAgentApprovedInternal(accountPublicKey, burnerIndex, forceRotateAgent, effSignal);
            const signed = await opts.signer.predictionsSignL1Action(accountPublicKey, burnerIndex, action);
            throwIfAborted(effSignal, preDispatchAbort);
            const env = await postExchange(
              {
                action,
                nonce: signed.nonce,
                signature: wireSignatureToHexJson(signed.signature)
              },
              effSignal,
              () => {
                dispatched = true;
                onDispatchState?.(true);
              }
            );
            if (env.status !== 'ok') {
              throw classifyPredictionsError(
                extractExchangeErrorDetail(env.response, 'Hyperliquid action failed'),
                fallbackErrKey
              );
            }
            if (typeof env.response === 'object' && env.response?.data?.statuses) {
              return env.response.data.statuses;
            }
            return [];
          };

          try {
            return await executeOnce(false);
          } catch (err) {
            const normalized = normalizeLockedExchangeError(err, dispatched, fallbackErrKey);
            if (
              !effSignal.aborted &&
              (normalized.code === 'AGENT_UNAPPROVED' || isAgentMissingError(normalized.message))
            ) {
              approvedAgentCache.delete(`${accountPublicKey.toLowerCase()}:${burnerIndex}`);
              return executeOnce(true);
            }
            throw normalized;
          }
        });
      });
    } catch (err) {
      throw normalizeLockedExchangeError(err, dispatched, fallbackErrKey);
    }
  }

  async function runLockedUserAction(
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    draftAction: Parameters<PredictionsSignerPort['predictionsSignUserAction']>[2],
    credential: string | undefined,
    fallbackErrKey: 'predictionsPositionActionFailed' | 'predictionsWithdrawFailed' | 'predictionsOrderSubmitFailed',
    signal?: AbortSignal,
    platformCredential?: PlatformAuthCredential
  ): Promise<void> {
    const hasImmediateCred = credential !== undefined || platformCredential !== undefined;
    const lockTimeoutMs =
      !hasImmediateCred && (draftAction.type === 'withdraw3' || draftAction.type === 'spotSend') ? 90_000 : 15_000;
    const preDispatchAbort = (msg: string) => new PredictionsError('UNKNOWN', fallbackErrKey, msg, false, msg);
    let dispatched = false;
    try {
      await withPerpsMutex(
        `predictions-tx:${burnerAddress.toLowerCase()}`,
        async lockSignal => {
          await withLinkedSignal(signal, lockSignal, async effSignal => {
            throwIfAborted(effSignal, preDispatchAbort);
            const signed = await opts.signer.predictionsSignUserAction(accountPublicKey, burnerIndex, draftAction, {
              credential,
              ...(platformCredential !== undefined ? { platformCredential } : {})
            });
            throwIfAborted(effSignal, preDispatchAbort);
            const env = await postExchange(
              {
                action: signed.action,
                nonce: signed.nonce,
                signature: wireSignatureToHexJson(signed.signature)
              },
              effSignal,
              () => {
                dispatched = true;
              }
            );
            if (env.status !== 'ok') {
              throw classifyPredictionsError(
                extractExchangeErrorDetail(env.response, 'Hyperliquid transfer rejected'),
                fallbackErrKey
              );
            }
          });
        },
        lockTimeoutMs
      );
    } catch (err) {
      throw normalizeLockedExchangeError(err, dispatched, fallbackErrKey);
    }
  }

  return {
    ensureAgentApproved(accountPublicKey, burnerIndex, o) {
      return ensureAgentApprovedInternal(accountPublicKey, burnerIndex, o?.forceRotate);
    },

    async placeOrder(input) {
      const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const cloid = input.cloid ?? generatePerpsCloid();
      const enc = encodeOutcome(input.outcomeId, input.side);
      const coin = outcomeCoin(enc);
      const asset = outcomeAssetId(enc);
      let effectiveBuilder = input.builder;
      if (
        effectiveBuilder &&
        !input.closeOnly &&
        input.isBuy &&
        typeof opts.infoClient.fetchMaxBuilderFee === 'function'
      ) {
        const approvedTenths = await opts.infoClient
          .fetchMaxBuilderFee(input.burnerAddress, effectiveBuilder.address)
          .catch(() => 0);
        if (!Number.isFinite(approvedTenths) || approvedTenths < Math.round(effectiveBuilder.feeBps * 10)) {
          effectiveBuilder = null;
        }
      }
      const action = buildPredictionsOrderAction({ ...input, builder: effectiveBuilder, cloid });

      const journal: PendingPredictionOrder = {
        cloid,
        coin,
        asset,
        user: input.burnerAddress,
        network: opts.network,
        submittedAt: getNow()
      };
      await reservePendingOrder(journal);

      let orderDispatched = false;
      try {
        const statuses = await runLockedL1(
          input.accountPublicKey,
          input.burnerIndex,
          input.burnerAddress,
          action as unknown as Record<string, unknown>,
          'predictionsOrderSubmitFailed',
          undefined,
          dispatched => {
            orderDispatched = dispatched;
          }
        );
        const firstErr = statuses.find(s => Boolean(s.error))?.error;
        if (firstErr) {
          orderDispatched = false;
          await clearPendingCloids([cloid]);
          throw classifyPredictionsError(firstErr, 'predictionsOrderSubmitFailed');
        }
        await clearPendingCloids([cloid]);
        reportOperation({
          operation: 'predictions_order',
          result: 'completed',
          durationMs: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt)
        });
        return { ok: true, reconciled: false, statuses };
      } catch (err) {
        const classified = classifyPredictionsError(err, 'predictionsOrderSubmitFailed');
        const keepCloidInJournal =
          orderDispatched && (isAmbiguousHyperliquidError(classified) || isAmbiguousHyperliquidError(err));
        if (keepCloidInJournal) {
          try {
            const [openOrders, recentFills] = await Promise.all([
              opts.infoClient.fetchFrontendOpenOrders(input.burnerAddress),
              opts.infoClient.fetchUserFillsByTime(input.burnerAddress, journal.submittedAt - 5_000)
            ]);
            const openHit = openOrders.find(o => o.cloid?.toLowerCase() === cloid.toLowerCase());
            const fillHit = recentFills.find(f => f.cloid?.toLowerCase() === cloid.toLowerCase());
            if (openHit || fillHit) {
              await clearPendingCloids([cloid]);
              reportOperation({
                operation: 'predictions_order',
                result: 'completed',
                durationMs: Math.round(
                  (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt
                )
              });
              const statuses: ExchangeOrderStatusItem[] = [
                fillHit
                  ? { filled: { totalSz: fillHit.sz, avgPx: fillHit.px, oid: fillHit.oid, cloid } }
                  : { resting: { oid: openHit!.oid, cloid } }
              ];
              return { ok: true, reconciled: true, statuses };
            }
          } catch {
            // Keep cloid in journal when reconciliation query fails or lags indexing
          }
        }
        reportOperation({
          operation: 'predictions_order',
          result: 'errored',
          errorKind: classifyError(classified),
          durationMs: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt)
        });
        if (!keepCloidInJournal) {
          await clearPendingCloids([cloid]);
        }
        throw classified;
      }
    },

    cancelOrders(input) {
      const cancels = input.cancels.map(c => ({
        asset: outcomeAssetId(encodeOutcome(c.outcomeId, c.side)),
        oid: c.oid
      }));
      return runLockedL1(
        input.accountPublicKey,
        input.burnerIndex,
        input.burnerAddress,
        buildCancelAction(cancels),
        'predictionsCancelOrderFailed'
      );
    },

    usdClassTransfer(network, accountPublicKey, burnerIndex, burnerAddress, amount, toPerp, signal) {
      const draft = buildUsdClassTransferAction(network, amount, toPerp, getNow());
      return runLockedUserAction(
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        draft,
        undefined,
        'predictionsPositionActionFailed',
        signal
      );
    },

    withdraw3(network, accountPublicKey, burnerIndex, burnerAddress, amount, credential, signal, platformCredential) {
      const draft = buildWithdraw3Action(network, burnerAddress, amount, getNow());
      return runLockedUserAction(
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        draft,
        credential,
        'predictionsWithdrawFailed',
        signal,
        platformCredential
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
        credential,
        'predictionsWithdrawFailed',
        signal,
        platformCredential
      );
    },

    approveBuilderFee(network, accountPublicKey, burnerIndex, burnerAddress, builder, feeBps, signal) {
      const draft = buildApproveBuilderFeeAction(network, builder, feeBps, getNow());
      return runLockedUserAction(
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        draft,
        undefined,
        'predictionsOrderSubmitFailed',
        signal
      );
    },

    clearCache() {
      approvedAgentCache.clear();
    },

    reconcilePendingOrders(user) {
      const targetUser = user.toLowerCase() as Address;
      const existing = inFlightReconcileOrders.get(targetUser);
      if (existing) return existing;

      const promise = (async () => {
        const snapshot = await withPerpsMutex('predictions-cloid-journal', async () => {
          const all = await readPendingJournal();
          const mine = all.filter(e => matchesNetwork(e) && e.user.toLowerCase() === targetUser);
          return { mine, totalCount: all.length };
        });
        if (snapshot.mine.length === 0) {
          return { matched: [], remaining: snapshot.totalCount };
        }
        const earliest = snapshot.mine.reduce((min, e) => Math.min(min, e.submittedAt), snapshot.mine[0]!.submittedAt);
        const [openOrders, recentFills] = await Promise.all([
          opts.infoClient.fetchFrontendOpenOrders(targetUser),
          opts.infoClient.fetchUserFillsByTime(targetUser, Math.max(0, earliest - 5_000))
        ]);
        const openCloids = new Set(openOrders.map(o => o.cloid?.toLowerCase()).filter(Boolean));
        const fillCloids = new Set(recentFills.map(f => f.cloid?.toLowerCase()).filter(Boolean));
        const matched = snapshot.mine
          .filter(e => openCloids.has(e.cloid.toLowerCase()) || fillCloids.has(e.cloid.toLowerCase()))
          .map(e => e.cloid);
        const matchedSet = new Set(matched.map(c => c.toLowerCase()));
        const pollAt = getNow();
        const expired = snapshot.mine
          .filter(
            e => !matchedSet.has(e.cloid.toLowerCase()) && pollAt - e.submittedAt >= PREDICTIONS_PENDING_CLOID_TTL_MS
          )
          .map(e => e.cloid);
        const toPrune = [...matched, ...expired];
        const remaining = await withPerpsMutex('predictions-cloid-journal', async () =>
          toPrune.length > 0 ? clearPendingCloidsInner(toPrune) : (await readPendingJournal()).length
        );
        return { matched, remaining };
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
