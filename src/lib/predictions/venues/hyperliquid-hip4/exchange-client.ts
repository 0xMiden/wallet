import type { Address, Hex } from 'viem';

import type { HyperliquidNetwork, HyperliquidWireSignature } from 'lib/miden/perps-key/hyperliquid-digest';
import {
  buildApproveBuilderFeeAction,
  buildCancelAction,
  buildCancelByCloidAction,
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
import { isAmbiguousHyperliquidError } from 'lib/perps/funding/adapter';
import { throwIfAborted, withLinkedSignal, withPerpsMutex } from 'lib/perps/lock';
import { postPerpsJson } from 'lib/perps/transport';
import { getStorageProvider, type StorageProvider } from 'lib/platform/storage-adapter';
import { PREDICTIONS_PENDING_CLOIDS_STORAGE_KEY, PREDICTIONS_PENDING_CLOID_TTL_MS } from 'lib/predictions/config';
import { classifyPredictionsError, PredictionsError } from 'lib/predictions/errors';
import { quantizeOutcomePrice, quantizeOutcomeShares } from 'lib/predictions/precision';
import type { PredictionsSignerPort } from 'lib/predictions/signing';
import type { CancelPredictionOrderInput, PlacePredictionOrderInput } from 'lib/predictions/venue';
import { classifyError } from 'lib/telemetry';
import { reportOperation } from 'lib/telemetry/report-operation';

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

function isAgentMissingError(message: string): boolean {
  const lc = message.toLowerCase();
  return lc.includes('user or api wallet does not exist') || lc.includes('agent_not_initialized');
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

export interface Hip4ExchangeClient {
  ensureAgentApproved: (
    accountPublicKey: string,
    burnerIndex: number,
    opts?: { forceRotate?: boolean }
  ) => Promise<Address>;
  placeOrder: (input: PlacePredictionOrderInput) => Promise<ExchangeOrderResult>;
  cancelOrders: (input: CancelPredictionOrderInput) => Promise<ExchangeOrderStatusItem[]>;
  cancelByCloid: (
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    cancels: Array<{ outcomeId: number; side: 0 | 1; cloid: Hex }>
  ) => Promise<ExchangeOrderStatusItem[]>;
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
    signal?: AbortSignal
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
    signal?: AbortSignal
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
  clearCache: () => void;
}

export function buildHip4ExchangeClient(opts: {
  apiUrl: string;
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

  const postExchange = (
    body: unknown,
    signal?: AbortSignal,
    onBeforeFetch?: () => void
  ): Promise<RawExchangeEnvelope> =>
    postPerpsJson<RawExchangeEnvelope>(exchangeUrl, body, {
      retryable: false,
      signal,
      onBeforeFetch,
      fetchImpl: opts.fetchImpl
    });

  async function recordPendingCloids(entries: PendingCloidEntry[]): Promise<void> {
    try {
      const existingMap = await storage.get([PREDICTIONS_PENDING_CLOIDS_STORAGE_KEY]);
      const existing = (existingMap?.[PREDICTIONS_PENDING_CLOIDS_STORAGE_KEY] ?? []) as PendingCloidEntry[];
      const now = getNow();
      const kept = existing.filter(e => now - e.submittedAt < PREDICTIONS_PENDING_CLOID_TTL_MS);
      await storage.set({ [PREDICTIONS_PENDING_CLOIDS_STORAGE_KEY]: [...kept, ...entries] });
    } catch {
      // Best-effort journaling
    }
  }

  async function clearPendingCloids(cloids: Hex[]): Promise<void> {
    if (cloids.length === 0) return;
    try {
      const removeSet = new Set(cloids.map(c => c.toLowerCase()));
      const existingMap = await storage.get([PREDICTIONS_PENDING_CLOIDS_STORAGE_KEY]);
      const existing = (existingMap?.[PREDICTIONS_PENDING_CLOIDS_STORAGE_KEY] ?? []) as PendingCloidEntry[];
      await storage.set({
        [PREDICTIONS_PENDING_CLOIDS_STORAGE_KEY]: existing.filter(e => !removeSet.has(e.cloid.toLowerCase()))
      });
    } catch {
      // Ignore cleanup failure
    }
  }

  async function ensureAgentApprovedInternal(
    accountPublicKey: string,
    burnerIndex: number,
    forceRotate = false,
    signal?: AbortSignal
  ): Promise<Address> {
    return withPerpsMutex(`predictions-agent:${accountPublicKey.toLowerCase()}:${burnerIndex}`, async lockSignal =>
      withLinkedSignal(signal, lockSignal, async effSignal => {
        throwIfAborted(effSignal, msg => new PredictionsError('NETWORK', 'predictionsOrderSubmitFailed', msg, true));
        const cacheKey = `${accountPublicKey.toLowerCase()}:${burnerIndex}`;
        if (!forceRotate) {
          const cached = approvedAgentCache.get(cacheKey);
          if (cached) return cached;
        }

        const ensured = await opts.signer.predictionsEnsureAgent(accountPublicKey, burnerIndex, {
          forceRotate
        });
        throwIfAborted(effSignal, msg => new PredictionsError('NETWORK', 'predictionsOrderSubmitFailed', msg, true));
        if (ensured.alreadyApproved && !forceRotate) {
          approvedAgentCache.set(cacheKey, ensured.agentAddress);
          return ensured.agentAddress;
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
            typeof env.response === 'string' ? env.response : 'Agent approval rejected',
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
    signal?: AbortSignal
  ): Promise<ExchangeOrderStatusItem[]> {
    return withPerpsMutex(`predictions-tx:${burnerAddress.toLowerCase()}`, async lockSignal => {
      return withLinkedSignal(signal, lockSignal, async effSignal => {
        const executeOnce = async (forceRotateAgent: boolean): Promise<ExchangeOrderStatusItem[]> => {
          throwIfAborted(effSignal, msg => new PredictionsError('NETWORK', fallbackErrKey, msg, true));
          await ensureAgentApprovedInternal(accountPublicKey, burnerIndex, forceRotateAgent, effSignal);
          const signed = await opts.signer.predictionsSignL1Action(accountPublicKey, burnerIndex, action);
          throwIfAborted(effSignal, msg => new PredictionsError('NETWORK', fallbackErrKey, msg, true));
          const env = await postExchange(
            {
              action,
              nonce: signed.nonce,
              signature: wireSignatureToHexJson(signed.signature)
            },
            effSignal
          );
          if (env.status !== 'ok') {
            throw classifyPredictionsError(
              typeof env.response === 'string' ? env.response : 'Hyperliquid action failed',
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
          const classified = classifyPredictionsError(err, fallbackErrKey);
          if (
            !effSignal.aborted &&
            (classified.code === 'AGENT_UNAPPROVED' || isAgentMissingError(classified.message))
          ) {
            approvedAgentCache.delete(`${accountPublicKey.toLowerCase()}:${burnerIndex}`);
            return executeOnce(true);
          }
          throw classified;
        }
      });
    });
  }

  async function runLockedUserAction(
    accountPublicKey: string,
    burnerIndex: number,
    burnerAddress: Address,
    draftAction: Parameters<PredictionsSignerPort['predictionsSignUserAction']>[2],
    credential: string | undefined,
    fallbackErrKey: 'predictionsPositionActionFailed' | 'predictionsWithdrawFailed' | 'predictionsOrderSubmitFailed',
    signal?: AbortSignal
  ): Promise<void> {
    const lockTimeoutMs =
      credential === undefined && (draftAction.type === 'withdraw3' || draftAction.type === 'spotSend')
        ? 90_000
        : 15_000;
    await withPerpsMutex(
      `predictions-tx:${burnerAddress.toLowerCase()}`,
      async lockSignal => {
        await withLinkedSignal(signal, lockSignal, async effSignal => {
          let dispatched = false;
          try {
            throwIfAborted(effSignal, msg => new PredictionsError('NETWORK', fallbackErrKey, msg, true));
            const signed = await opts.signer.predictionsSignUserAction(accountPublicKey, burnerIndex, draftAction, {
              credential
            });
            throwIfAborted(effSignal, msg => new PredictionsError('NETWORK', fallbackErrKey, msg, true));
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
                typeof env.response === 'string' ? env.response : 'Hyperliquid transfer rejected',
                fallbackErrKey
              );
            }
          } catch (err) {
            if (!dispatched && isAmbiguousHyperliquidError(err)) {
              const detail = err instanceof Error ? err.message : String(err ?? 'Pre-dispatch failure');
              throw new PredictionsError('UNKNOWN', fallbackErrKey, detail, false, detail);
            }
            throw err;
          }
        });
      },
      lockTimeoutMs
    );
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

      const journal: PendingCloidEntry = {
        cloid,
        coin,
        asset,
        user: input.burnerAddress,
        submittedAt: getNow()
      };
      await recordPendingCloids([journal]);

      try {
        const statuses = await runLockedL1(
          input.accountPublicKey,
          input.burnerIndex,
          input.burnerAddress,
          action as unknown as Record<string, unknown>,
          'predictionsOrderSubmitFailed'
        );
        const firstErr = statuses.find(s => Boolean(s.error))?.error;
        if (firstErr) {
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
        let keepCloidInJournal = classified.code === 'NETWORK' || classified.code === 'RATE_LIMITED';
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
            keepCloidInJournal = false;
          } catch {
            // Keep cloid in journal when reconciliation query fails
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

    cancelByCloid(accountPublicKey, burnerIndex, burnerAddress, cancels) {
      const wired = cancels.map(c => ({
        asset: outcomeAssetId(encodeOutcome(c.outcomeId, c.side)),
        cloid: c.cloid
      }));
      return runLockedL1(
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        buildCancelByCloidAction(wired),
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

    withdraw3(network, accountPublicKey, burnerIndex, burnerAddress, amount, credential, signal) {
      const draft = buildWithdraw3Action(network, burnerAddress, amount, getNow());
      return runLockedUserAction(
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        draft,
        credential,
        'predictionsWithdrawFailed',
        signal
      );
    },

    spotSend(network, accountPublicKey, burnerIndex, burnerAddress, destination, token, amount, credential, signal) {
      const draft = buildSpotSendAction(network, destination, token, amount, getNow());
      return runLockedUserAction(
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        draft,
        credential,
        'predictionsWithdrawFailed',
        signal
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
    }
  };
}
