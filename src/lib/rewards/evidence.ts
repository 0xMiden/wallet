import { compareAccountIds } from 'lib/miden/activity/utils';
import { GC_SALES } from 'lib/miden/arcade/gc-sale';
import { ITransactionStatus, type ITransaction, type ITransactionType } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { isSwapPair } from 'lib/miden/swap/tokens';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import type { PerpsUserFill } from 'lib/perps/types';
import type { PredictionHoldingPosition, PredictionSettledOutcome } from 'lib/predictions/types';
import { parseOutcomeCoin } from 'lib/predictions/venues/hyperliquid-hip4/encoding';
import type { TokenPrices } from 'lib/prices/binance';

import type { RewardsCandidateEvent } from './calculator';
import { getRewardsLifecycleGeneration } from './store';
import type { PendingRewardsActivity } from './types';
import { parsePositiveUsd, valueMidenAssetUsd } from './valuation';

/** Exact `ITransactionType` values read via the indexed `[badgeNetwork+status+type]` query. */
export const REWARDS_EVIDENCE_ROW_TYPES: readonly ITransactionType[] = [
  'swap',
  'earn-deposit',
  'earn-withdraw',
  'bridged-receive',
  'bridged-send',
  'send',
  'register-name',
  'consume'
];

const PENDING_EVIDENCE_ROW_TYPES: readonly ITransactionType[] = [
  'swap',
  'earn-deposit',
  'bridged-receive',
  'send',
  'register-name'
];

const GC_PACKAGE_MIN_USDCX = 1_000_000n; // 1 USDCx (6 decimals)

export const isChainTxId = (value: unknown): value is string =>
  typeof value === 'string' && /^(0x)?[0-9a-f]{64}$/i.test(value);

const normalizeNoteKey = (id: string): string => id.toLowerCase().replace(/^0x/, '');
const normalizeIdKey = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed ? trimmed : null;
};

const normalizeMs = (ts: number | undefined): number => {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return 0;
  return ts < 100_000_000_000 ? Math.trunc(ts * 1000) : Math.trunc(ts);
};

export interface TransferExclusionSets {
  midenIds: Set<string>;
  externalIds: Set<string>;
  addresses: Set<string>;
  txHashes: Set<string>;
}

type TransferEvidence = {
  midenTxId?: string;
  externalId?: string;
  depositAddress?: string;
  txHash?: string;
};

type RewardsTransactionEvidence = Pick<
  ITransaction,
  | 'accountId'
  | 'amount'
  | 'badgeNetwork'
  | 'completedAt'
  | 'consumeEntryPoint'
  | 'dappOrigins'
  | 'extraInputs'
  | 'faucetId'
  | 'id'
  | 'initiatedAt'
  | 'noteId'
  | 'noteIds'
  | 'recovered'
  | 'restoredFromBackup'
  | 'secondaryAccountId'
  | 'status'
  | 'transactionId'
  | 'type'
> & { consumedNotes?: ReadonlyArray<{ id: string }> };

/**
 * Builds normalized lookup sets of identifiers belonging to Perps & Predictions funding transfers
 * and Earn Smart Withdraws so internal funding/withdraw legs are NEVER double-counted as Miden bridges.
 */
export function buildTransferExclusionSets(
  perpsTransfers: readonly TransferEvidence[],
  predictionsTransfers: readonly TransferEvidence[],
  earnWithdrawRows: readonly RewardsTransactionEvidence[] = []
): TransferExclusionSets {
  const midenIds = new Set<string>();
  const externalIds = new Set<string>();
  const addresses = new Set<string>();
  const txHashes = new Set<string>();

  for (const t of [...perpsTransfers, ...predictionsTransfers]) {
    const m = normalizeIdKey(t.midenTxId);
    if (m) midenIds.add(m);
    const e = normalizeIdKey(t.externalId);
    if (e) externalIds.add(e);
    const d = normalizeIdKey(t.depositAddress);
    if (d) addresses.add(d);
    const h = normalizeIdKey(t.txHash);
    if (h) txHashes.add(h);
  }

  for (const w of earnWithdrawRows) {
    const id = normalizeIdKey(w.id);
    if (id) midenIds.add(id);
    const note = normalizeIdKey(w.extraInputs?.midenNoteId);
    if (note) externalIds.add(note);
    const nonce = normalizeIdKey(w.extraInputs?.withdrawIntentNonce);
    if (nonce) externalIds.add(nonce);
    const evmHash = normalizeIdKey(w.extraInputs?.evmTxHash);
    if (evmHash) txHashes.add(evmHash);
  }

  return { midenIds, externalIds, addresses, txHashes };
}

function isExcludedByTransfers(row: RewardsTransactionEvidence, exclusions: TransferExclusionSets): boolean {
  const keys = [normalizeIdKey(row.id), normalizeIdKey(row.transactionId)];
  if (keys.some(k => k && exclusions.midenIds.has(k))) return true;

  const ext = row.extraInputs;
  if (!ext) return false;

  if (normalizeIdKey(ext.earnWithdrawTxId)) return true;
  if (normalizeIdKey(ext.bridgeIn?.earnWithdrawTxId)) return true;

  const candidates = [
    normalizeIdKey(ext.midenNoteId),
    normalizeIdKey(ext.intentNonce),
    normalizeIdKey(ext.bridgeIn?.midenNoteId),
    normalizeIdKey(ext.bridgeIn?.intentNonce),
    normalizeIdKey(ext.oneClick?.quote?.depositAddress),
    normalizeIdKey(ext.oneClick?.depositAddress)
  ];
  if (candidates.some(c => c && (exclusions.externalIds.has(c) || exclusions.addresses.has(c)))) return true;

  const addrCandidates = [
    normalizeIdKey(row.secondaryAccountId),
    normalizeIdKey(ext.destinationAddress),
    normalizeIdKey(ext.sourceAddress),
    normalizeIdKey(ext.oneClick?.depositAddress)
  ];
  if (addrCandidates.some(a => a && exclusions.addresses.has(a))) return true;

  const hashCandidates = [
    normalizeIdKey(ext.evmTxHash),
    normalizeIdKey(ext.fillTxHash),
    normalizeIdKey(ext.claimTxHash),
    normalizeIdKey(ext.oneClick?.originTransactionHash),
    normalizeIdKey(ext.bridgeIn?.evmTxHash)
  ];
  return hashCandidates.some(h => h && exclusions.txHashes.has(h));
}

function isConfirmedBridgedSend(row: RewardsTransactionEvidence): boolean {
  const ext = row.extraInputs;
  if (!ext || typeof ext.provider !== 'string') return false;
  switch (ext.provider) {
    case 'epoch':
      return ext.epochStatus === 'confirmed';
    case 'agglayer':
      return ext.claimStatus === 'claimed';
    case 'usdcx':
      return ext.usdcxBurn?.phase === 'confirmed';
    case 'near-intents':
      return ext.oneClick?.phase === 'delivered';
    default:
      return false;
  }
}

export interface NormalizeMidenRowsInput {
  rows: readonly RewardsTransactionEvidence[];
  accounts: readonly string[];
  perpsTransfers?: Parameters<typeof buildTransferExclusionSets>[0];
  predictionsTransfers?: Parameters<typeof buildTransferExclusionSets>[1];
  prices?: TokenPrices;
  nativeFaucetId?: string | null;
  valueAssetUsd?: typeof valueMidenAssetUsd;
}

/**
 * Normalizes settled local Mainnet Miden transactions into verified `RewardsCandidateEvent`s.
 * Enforces strict settlement, fail-closed USD valuation, backup/recovery exclusion, and
 * HyperCore transfer de-duplication.
 */
export async function normalizeMidenTransactions(input: NormalizeMidenRowsInput): Promise<RewardsCandidateEvent[]> {
  const {
    rows,
    accounts,
    perpsTransfers = [],
    predictionsTransfers = [],
    prices,
    nativeFaucetId,
    valueAssetUsd = valueMidenAssetUsd
  } = input;

  if (accounts.length === 0) return [];

  const eligible = rows.filter(
    row =>
      row.badgeNetwork === 'mainnet' &&
      row.status === ITransactionStatus.Completed &&
      !row.restoredFromBackup &&
      !row.recovered &&
      accounts.some(acc => compareAccountIds(acc, row.accountId))
  );

  const earnWithdrawRows = eligible.filter(r => r.type === 'earn-withdraw' && r.extraInputs?.phase === 'received');
  const exclusions = buildTransferExclusionSets(perpsTransfers, predictionsTransfers, earnWithdrawRows);

  const swapClaimsByOrder = new Map<string, RewardsTransactionEvidence[]>();
  const consumeTxByNoteId = new Map<string, { transactionId: string; accountId: string }>();
  for (const row of eligible) {
    if (row.type !== 'consume' || !isChainTxId(row.transactionId)) continue;
    const orderTxId = row.extraInputs?.swapOrderTxId;
    if (typeof orderTxId === 'string') {
      const bucket = swapClaimsByOrder.get(orderTxId);
      if (bucket) bucket.push(row);
      else swapClaimsByOrder.set(orderTxId, [row]);
    }
    const claimedIds = [
      ...(row.noteIds ?? (row.noteId ? [row.noteId] : [])),
      ...(row.consumedNotes ?? []).map(n => n.id)
    ];
    for (const cid of claimedIds) {
      if (typeof cid === 'string' && cid)
        consumeTxByNoteId.set(normalizeNoteKey(cid), { transactionId: row.transactionId, accountId: row.accountId });
    }
  }

  const priceValuate = async (faucetId: string | undefined, amount: bigint | undefined) =>
    valueAssetUsd({
      faucetId,
      amount,
      network: MIDEN_NETWORK_NAME.MAINNET,
      nativeFaucetId,
      prices
    });

  const events: RewardsCandidateEvent[] = [];
  const gcSale = GC_SALES[MIDEN_NETWORK_NAME.MAINNET];

  for (const row of eligible) {
    const settledAt = normalizeMs(row.completedAt ?? row.initiatedAt);
    if (settledAt <= 0) continue;

    switch (row.type) {
      case 'swap': {
        if (!isChainTxId(row.transactionId)) break;
        if (typeof row.amount !== 'bigint' || row.amount <= 0n || !row.faucetId) break;
        const requestedAmount = row.extraInputs?.requestedAmount;
        const requestedFaucetId = row.extraInputs?.requestedFaucetId;
        if (typeof requestedAmount !== 'bigint' || requestedAmount <= 0n || typeof requestedFaucetId !== 'string')
          break;
        if (!isSwapPair(row.faucetId, requestedFaucetId)) break;
        const claims = (swapClaimsByOrder.get(row.id) ?? []).filter(c => compareAccountIds(row.accountId, c.accountId));
        // Only skip reclaimed orders when zero settled payback was delivered; keep settled partial fills!
        const seenNotes = new Set<string>();
        const seenTxs = new Set<string>();
        let settledReceivedAtomic = 0n;
        let latestSettleAt = settledAt;

        for (const claim of claims) {
          if (
            claim.extraInputs?.swapSettleKind !== 'settle' ||
            !compareAccountIds(claim.faucetId ?? '', requestedFaucetId) ||
            typeof claim.amount !== 'bigint' ||
            claim.amount <= 0n
          ) {
            continue;
          }
          if (!isChainTxId(claim.transactionId) || seenTxs.has(claim.transactionId)) continue;
          const noteIds = claim.noteIds ?? (claim.noteId ? [claim.noteId] : []);
          const keys = noteIds.map(normalizeNoteKey);
          if (keys.length === 0 || new Set(keys).size !== keys.length || keys.some(k => seenNotes.has(k))) continue;

          keys.forEach(k => seenNotes.add(k));
          seenTxs.add(claim.transactionId);
          settledReceivedAtomic += claim.amount;
          const cAt = normalizeMs(claim.completedAt ?? claim.initiatedAt);
          if (cAt > latestSettleAt) latestSettleAt = cAt;
        }

        if (settledReceivedAtomic <= 0n) break;

        const settledReceivedUsd = await priceValuate(requestedFaucetId, settledReceivedAtomic);
        const fullOfferedUsd = await priceValuate(row.faucetId, row.amount);
        if (settledReceivedUsd <= 0 || fullOfferedUsd <= 0) break;

        const fillScaleBps =
          settledReceivedAtomic >= requestedAmount
            ? 1
            : Number((settledReceivedAtomic * 1_000_000n) / requestedAmount) / 1_000_000;
        const proRataOfferedUsd = fullOfferedUsd * Math.min(1, Math.max(0, fillScaleBps));
        const notionalUsd = Math.min(proRataOfferedUsd, settledReceivedUsd);
        if (!(notionalUsd > 0)) break;

        events.push({
          kind: 'swap',
          id: `swap:${row.transactionId}`,
          accountId: row.accountId,
          offeredFaucetId: row.faucetId,
          requestedFaucetId,
          notionalUsd,
          settledAt: latestSettleAt,
          verifyTxIds: [row.transactionId, ...seenTxs]
        });
        break;
      }

      case 'earn-deposit': {
        if (!isChainTxId(row.transactionId)) break;
        if (row.extraInputs?.epochStatus !== 'confirmed') break;
        const notionalUsd = await priceValuate(row.faucetId ?? row.extraInputs?.sourceFaucetId, row.amount);
        if (!(notionalUsd > 0)) break;
        events.push({
          kind: 'earn-deposit',
          id: `earn-deposit:${row.id}`,
          accountId: row.accountId,
          notionalUsd,
          settledAt,
          verifyTxIds: [row.transactionId]
        });
        break;
      }

      case 'earn-withdraw': {
        if (row.extraInputs?.phase !== 'received') break;
        const withdrawAmount = typeof row.amount === 'bigint' && row.amount > 0n ? row.amount : undefined;
        // Fail closed via allowlisted Miden valuation only (never fallback to unallowlisted sourceAmount strings).
        const notionalUsd = withdrawAmount
          ? await priceValuate(row.faucetId ?? row.extraInputs?.destinationFaucetId, withdrawAmount)
          : 0;
        if (!(notionalUsd > 0)) break;
        events.push({
          kind: 'earn-withdraw',
          id: `earn-withdraw:${row.id}`,
          accountId: row.accountId,
          notionalUsd,
          settledAt
        });
        break;
      }

      case 'bridged-receive': {
        if (row.extraInputs?.phase !== 'received') break;
        if (isExcludedByTransfers(row, exclusions)) break;
        const provider = row.extraInputs?.provider;
        if (
          provider === 'near-intents' &&
          row.extraInputs?.oneClick?.phase &&
          row.extraInputs.oneClick.phase !== 'delivered'
        )
          break;
        if (row.transactionId && !isChainTxId(row.transactionId)) break;
        const noteId = row.extraInputs?.midenNoteId;
        const destinationNoteIds = row.extraInputs?.oneClick?.destinationNoteIds;
        const linkedNoteIds = [
          ...(typeof noteId === 'string' ? [noteId] : []),
          ...(Array.isArray(destinationNoteIds)
            ? destinationNoteIds.filter((id): id is string => typeof id === 'string')
            : [])
        ];
        const linkedConsumeTxId = linkedNoteIds
          .map(id => consumeTxByNoteId.get(normalizeNoteKey(id)))
          .find(link => link && compareAccountIds(row.accountId, link.accountId))?.transactionId;
        const verifyTxIds = isChainTxId(row.transactionId)
          ? [row.transactionId]
          : linkedConsumeTxId
            ? [linkedConsumeTxId]
            : undefined;
        if (!verifyTxIds) break;

        const notionalUsd = await priceValuate(row.faucetId, row.amount);
        if (!(notionalUsd > 0)) break;

        events.push({
          kind: 'bridge-in',
          id: `bridge-in:${row.id}`,
          accountId: row.accountId,
          notionalUsd,
          settledAt,
          ...(verifyTxIds ? { verifyTxIds } : {})
        });
        break;
      }

      case 'bridged-send': {
        if (!isChainTxId(row.transactionId)) break;
        if (isExcludedByTransfers(row, exclusions)) break;
        if (!isConfirmedBridgedSend(row)) break;

        const notionalUsd = await priceValuate(row.faucetId ?? row.extraInputs?.sourceFaucetId, row.amount);
        if (!(notionalUsd > 0)) break;

        events.push({
          kind: 'bridge-out',
          id: `bridge-out:${row.id}`,
          accountId: row.accountId,
          notionalUsd,
          settledAt,
          verifyTxIds: [row.transactionId]
        });
        break;
      }

      case 'send': {
        if (!isChainTxId(row.transactionId)) break;
        if (row.dappOrigins && row.dappOrigins.length > 0) break;
        const recipient = row.secondaryAccountId;
        if (!recipient || accounts.some(acc => compareAccountIds(acc, recipient))) break;
        if (isExcludedByTransfers(row, exclusions)) break;
        const notionalUsd = await priceValuate(row.faucetId, row.amount);
        if (!(notionalUsd > 0)) break;
        events.push({
          kind: 'send',
          id: `send:${row.transactionId}`,
          accountId: row.accountId,
          recipientKey: recipient.toLowerCase(),
          notionalUsd,
          settledAt,
          verifyTxIds: [row.transactionId]
        });
        break;
      }

      case 'register-name': {
        if (!isChainTxId(row.transactionId)) break;
        if (row.extraInputs?.phase !== 'owned') break;
        events.push({
          kind: 'miden-name',
          id: `miden-name:${row.transactionId}`,
          accountId: row.accountId,
          settledAt,
          verifyTxIds: [row.transactionId]
        });
        break;
      }

      case 'consume': {
        if (!isChainTxId(row.transactionId)) break;
        if (row.consumeEntryPoint !== 'arcade_gc_purchase') break;
        const gp = row.extraInputs?.gcPurchase;
        if (!gp || !gcSale) break;
        if (!compareAccountIds(gp.gcFaucetId, gcSale.gcFaucetId)) break;
        if (accounts.some(acc => compareAccountIds(acc, gp.sellerAccountId))) break;

        let fillAmount: bigint;
        try {
          fillAmount = BigInt(gp.fillAmount);
        } catch {
          break;
        }
        if (fillAmount < GC_PACKAGE_MIN_USDCX) break;

        const notionalUsd = await priceValuate(gp.payFaucetId, fillAmount);
        if (!(notionalUsd > 0)) break;

        events.push({
          kind: 'arcade-gc',
          id: `arcade-gc:${row.transactionId}`,
          accountId: row.accountId,
          notionalUsd,
          settledAt,
          verifyTxIds: [row.transactionId]
        });
        break;
      }

      default:
        break;
    }
  }

  return events;
}

export interface NormalizeHyperCoreFillsInput {
  accountId: string;
  burnerAddress: string;
  perpsFills?: readonly PerpsUserFill[];
  predictionsFills?: readonly PerpsUserFill[];
  predictionsHoldings?: readonly PredictionHoldingPosition[];
  settledOutcomes?: Readonly<Record<number, PredictionSettledOutcome>>;
  perpsIsTestnet?: boolean;
  predictionsIsTestnet?: boolean;
  minPredOrderNotionalUsd?: number;
}

/**
 * Normalizes HyperCore fills and settled HIP-4 positions with strict coin-namespace separation
 * (Perps coins vs `#encoding` HIP-4 coins) and fail-closed testnet rejection.
 */
export function normalizeHyperCoreFills(input: NormalizeHyperCoreFillsInput): RewardsCandidateEvent[] {
  const burnerLower = input.burnerAddress.trim().toLowerCase();
  if (!burnerLower) return [];

  const events: RewardsCandidateEvent[] = [];

  if (input.perpsIsTestnet !== true && input.perpsFills) {
    for (const fill of input.perpsFills) {
      if (!fill.coin || fill.coin.startsWith('#') || fill.coin.startsWith('+') || fill.coin.startsWith('@')) continue;
      if (parseOutcomeCoin(fill.coin) !== null) continue;
      const px = parsePositiveUsd(fill.px);
      const sz = parsePositiveUsd(fill.sz);
      const notionalUsd = px * sz;
      if (!(notionalUsd > 0)) continue;
      const settledAt = normalizeMs(fill.time);
      if (settledAt <= 0) continue;
      const parsedFee = Number.parseFloat(fill.fee);
      const feeUsd = Number.isFinite(parsedFee) ? parsedFee : 0;

      events.push({
        kind: 'perps-fill',
        id: `perps:${burnerLower}:${fill.hash || fill.tid}:${fill.oid}:${fill.tid}`,
        accountId: input.accountId,
        burnerLower,
        oid: fill.oid,
        coin: fill.coin,
        side: fill.side,
        dir: fill.dir ?? '',
        notionalUsd,
        feeUsd,
        settledAt
      });
    }
  }

  if (input.predictionsIsTestnet !== true) {
    const costByOutcomeSide = new Map<string, { costUsd: number; latestFillAt: number }>();

    if (input.predictionsFills) {
      for (const fill of input.predictionsFills) {
        const parsed = parseOutcomeCoin(fill.coin);
        if (!parsed) continue;
        const px = parsePositiveUsd(fill.px);
        const sz = parsePositiveUsd(fill.sz);
        const notionalUsd = px * sz;
        if (!(notionalUsd > 0)) continue;
        const settledAt = normalizeMs(fill.time);
        if (settledAt <= 0) continue;
        const action = fill.side === 'B' ? 'buy' : 'sell';

        events.push({
          kind: 'pred-fill',
          id: `pred:${burnerLower}:${fill.hash || fill.tid}:${fill.oid}:${fill.tid}`,
          accountId: input.accountId,
          burnerLower,
          oid: fill.oid,
          outcomeId: parsed.outcomeId,
          outcomeSide: parsed.side,
          action,
          notionalUsd,
          settledAt,
          minOrderNotionalUsd: input.minPredOrderNotionalUsd
        });

        const key = `${parsed.outcomeId}:${parsed.side}`;
        const prev = costByOutcomeSide.get(key) ?? { costUsd: 0, latestFillAt: 0 };
        const feeVal = Number.parseFloat(fill.fee);
        const safeFee = Number.isFinite(feeVal) && feeVal > 0 ? feeVal : 0;
        const delta = action === 'buy' ? notionalUsd + safeFee : -(notionalUsd - safeFee);
        costByOutcomeSide.set(key, {
          costUsd: Math.max(0, prev.costUsd + delta),
          latestFillAt: Math.max(prev.latestFillAt, settledAt)
        });
      }
    }

    if (input.predictionsHoldings) {
      for (const holding of input.predictionsHoldings) {
        const settled = holding.settled ?? input.settledOutcomes?.[holding.outcomeId];
        if (!settled) continue;
        const shares = parsePositiveUsd(holding.shares);
        const settledPx = parsePositiveUsd(settled.settledPxBySide[holding.side]);
        const payoutUsd = shares * settledPx;
        const fillBasis = costByOutcomeSide.get(`${holding.outcomeId}:${holding.side}`);
        const entryCost = parsePositiveUsd(holding.entryNtlUsd) || fillBasis?.costUsd || 0;
        if (!(entryCost > 0)) continue;
        const netProfitUsd = payoutUsd - entryCost;
        const settledAt = normalizeMs(settled.settledAt) || (fillBasis?.latestFillAt ?? 0);
        if (settledAt <= 0) continue;

        events.push({
          kind: 'pred-outcome',
          id: `pred-outcome:${burnerLower}:${holding.outcomeId}:${holding.side}`,
          accountId: input.accountId,
          burnerLower,
          outcomeId: holding.outcomeId,
          totalCostUsd: entryCost,
          netProfitUsd,
          settledAt
        });
      }
    }
  }

  return events;
}

/**
 * Extracts non-credited in-flight/unsettled rows using indexed Dexie range reads
 * for Pending-vs-Settled UI transparency. Zero points or streak are ever credited here.
 */
export function extractPendingActivity(
  rows: readonly RewardsTransactionEvidence[],
  accounts: readonly string[]
): PendingRewardsActivity[] {
  if (accounts.length === 0) return [];
  const pending: PendingRewardsActivity[] = [];

  for (const row of rows) {
    if (row.badgeNetwork !== 'mainnet' || row.restoredFromBackup || row.recovered) continue;
    if (!accounts.some(acc => compareAccountIds(acc, row.accountId))) continue;
    if (row.status === ITransactionStatus.Failed) continue;

    const startedAt = normalizeMs(row.initiatedAt);
    const inFlightStatus =
      row.status === ITransactionStatus.Queued ||
      row.status === ITransactionStatus.GeneratingTransaction ||
      row.status === ITransactionStatus.Unconfirmed;

    if (
      row.type === 'swap' &&
      (inFlightStatus ||
        (row.status === ITransactionStatus.Completed &&
          !row.extraInputs?.settledAt &&
          row.extraInputs?.reclaimedAt == null))
    ) {
      pending.push({
        id: `pending-swap:${row.id}`,
        vertical: 'swap',
        startedAt,
        titleKey: 'rewardsPendingSwap'
      });
    } else if (
      row.type === 'bridged-receive' &&
      row.extraInputs?.phase !== 'received' &&
      row.extraInputs?.phase !== 'failed'
    ) {
      pending.push({
        id: `pending-bridge:${row.id}`,
        vertical: 'bridge-in',
        startedAt,
        titleKey: 'rewardsPendingBridgeIn'
      });
    } else if (row.type === 'earn-deposit' && (inFlightStatus || row.extraInputs?.epochStatus === 'pending')) {
      pending.push({
        id: `pending-earn:${row.id}`,
        vertical: 'earn-deposit',
        startedAt,
        titleKey: 'rewardsPendingEarn'
      });
    } else if (
      row.type === 'register-name' &&
      row.extraInputs?.phase !== 'owned' &&
      row.extraInputs?.phase !== 'failed'
    ) {
      pending.push({
        id: `pending-name:${row.id}`,
        vertical: 'miden-name',
        startedAt,
        titleKey: 'rewardsPendingName'
      });
    } else if (row.type === 'send' && inFlightStatus) {
      pending.push({
        id: `pending-send:${row.id}`,
        vertical: 'send',
        startedAt,
        titleKey: 'rewardsPendingSend'
      });
    }
  }

  return pending.sort((a, b) => b.startedAt - a.startedAt).slice(0, 12);
}

function projectRewardsTransaction(row: ITransaction): RewardsTransactionEvidence {
  return {
    accountId: row.accountId,
    amount: row.amount,
    badgeNetwork: row.badgeNetwork,
    completedAt: row.completedAt,
    consumeEntryPoint: row.consumeEntryPoint,
    consumedNotes: Array.isArray(row.consumedNotes) ? row.consumedNotes.map(({ id }) => ({ id })) : undefined,
    dappOrigins: row.dappOrigins,
    extraInputs: row.extraInputs,
    faucetId: row.faucetId,
    id: row.id,
    initiatedAt: row.initiatedAt,
    noteId: row.noteId,
    noteIds: row.noteIds,
    recovered: row.recovered,
    restoredFromBackup: row.restoredFromBackup,
    secondaryAccountId: row.secondaryAccountId,
    status: row.status,
    transactionId: row.transactionId,
    type: row.type
  };
}

async function readTransactionEvidence(accounts: readonly string[]) {
  const pendingStatuses = [
    ITransactionStatus.Queued,
    ITransactionStatus.GeneratingTransaction,
    ITransactionStatus.Unconfirmed
  ];
  const keys = [
    ...REWARDS_EVIDENCE_ROW_TYPES.map(type => ['mainnet', ITransactionStatus.Completed, type]),
    ...pendingStatuses.flatMap(status => PENDING_EVIDENCE_ROW_TYPES.map(type => ['mainnet', status, type]))
  ];
  const rows: RewardsTransactionEvidence[] = [];
  await Repo.transactions
    .where('[badgeNetwork+status+type]')
    .anyOf(keys)
    .each(row => {
      if (
        !row.restoredFromBackup &&
        !row.recovered &&
        accounts.some(account => compareAccountIds(account, row.accountId))
      ) {
        rows.push(projectRewardsTransaction(row));
      }
    });
  return {
    settled: rows.filter(row => row.status === ITransactionStatus.Completed),
    pending: extractPendingActivity(rows, accounts)
  };
}

async function readTransferEvidence(table: typeof Repo.perpsTransfers | typeof Repo.predictionsTransfers) {
  const evidence: TransferEvidence[] = [];
  await table.each(({ midenTxId, externalId, depositAddress, txHash }) => {
    evidence.push({ midenTxId, externalId, depositAddress, txHash });
  });
  return evidence;
}

interface RewardsHistory {
  revisions: ReadonlyArray<string | undefined>;
  transactions: Awaited<ReturnType<typeof readTransactionEvidence>>;
  perpsTransfers: TransferEvidence[];
  predictionsTransfers: TransferEvidence[];
}

interface RewardsHistoryCache {
  identity: string;
  snapshot?: RewardsHistory;
  pending?: Promise<RewardsHistory>;
}

let rewardsHistory: RewardsHistoryCache | undefined;

export function clearRewardsHistory(): void {
  rewardsHistory = undefined;
}

function readRewardsHistory(accounts: readonly string[]): Promise<RewardsHistory> {
  const identity = JSON.stringify([getRewardsLifecycleGeneration(), [...accounts].sort()]);
  const cache = rewardsHistory?.identity === identity ? rewardsHistory : (rewardsHistory = { identity });
  if (cache.pending) return cache.pending;

  // The revision and its rows must be read in the same transaction.
  const transferTables = [Repo.perpsTransfers, Repo.predictionsTransfers];
  cache.pending = Repo.db
    .transaction('r', [Repo.rewardsEvidenceRevisions, Repo.transactions, ...transferTables], async () => {
      const revisions = (
        await Repo.rewardsEvidenceRevisions.bulkGet([
          Repo.Table.Transactions,
          Repo.Table.PerpsTransfers,
          Repo.Table.PredictionsTransfers
        ])
      ).map(row => row?.revision);
      const previous = cache.snapshot;
      const [transactions, perpsTransfers, predictionsTransfers] = await Promise.all([
        previous && previous.revisions[0] === revisions[0] ? previous.transactions : readTransactionEvidence(accounts),
        previous && previous.revisions[1] === revisions[1]
          ? previous.perpsTransfers
          : readTransferEvidence(Repo.perpsTransfers),
        previous && previous.revisions[2] === revisions[2]
          ? previous.predictionsTransfers
          : readTransferEvidence(Repo.predictionsTransfers)
      ]);
      return { revisions, transactions, perpsTransfers, predictionsTransfers };
    })
    .then(snapshot => {
      cache.snapshot = snapshot;
      return snapshot;
    })
    .finally(() => {
      cache.pending = undefined;
    });
  return cache.pending;
}

/** Settled Mainnet evidence is revalued with current prices even when the underlying rows are unchanged. */
export async function readSettledMidenTransactions(
  accounts: readonly string[],
  prices?: TokenPrices,
  nativeFaucetId?: string | null
): Promise<RewardsCandidateEvent[]> {
  if (accounts.length === 0) return [];
  const history = await readRewardsHistory(accounts);

  return normalizeMidenTransactions({
    rows: history.transactions.settled,
    accounts,
    perpsTransfers: history.perpsTransfers,
    predictionsTransfers: history.predictionsTransfers,
    prices,
    nativeFaucetId
  });
}

/** Indexed Dexie read for Pending-vs-Settled activity UI (never scans non-evidence rows). */
export async function readPendingMidenActivity(accounts: readonly string[]): Promise<PendingRewardsActivity[]> {
  if (accounts.length === 0) return [];
  return (await readRewardsHistory(accounts)).transactions.pending;
}
