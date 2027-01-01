import { borrowLinkOf } from 'lib/borrow/link';
import { compareAccountIds } from 'lib/miden/activity/utils';
import { ITransactionStatus, type ITransaction } from 'lib/miden/db/types';
import { isBurnerShieldEnabled } from 'lib/remote-config/values';

import { BADGE_EVIDENCE_TYPES, getIssuableBadges, hasDeliveredShieldFunding } from './evidence';
import {
  BADGE_BRIDGE_PROVIDERS,
  hasAnyBadgeWitness,
  normalizeBadgeTxId,
  readEarnedBadges,
  type BadgeBridgeProvider,
  type BadgeId,
  type BadgeWitness
} from './types';

function isBadgeBridgeProvider(value: unknown): value is BadgeBridgeProvider {
  return typeof value === 'string' && (BADGE_BRIDGE_PROVIDERS as readonly string[]).includes(value);
}

function completedEligibleRows(rows: readonly ITransaction[], accounts: readonly string[]): ITransaction[] {
  return rows.filter(
    row =>
      (row.recovered === true
        ? row.recoveredBadgeNetwork === 'mainnet'
        : row.badgeNetwork === 'mainnet' && row.restoredFromBackup !== true) &&
      row.status === ITransactionStatus.Completed &&
      accounts.some(account => compareAccountIds(account, row.accountId))
  );
}

function swapQualifies(
  row: ITransaction,
  completed: readonly ITransaction[]
): { txIds: string[]; orderId?: string } | null {
  if (row.type !== 'swap' || row.extraInputs?.reclaimedAt != null) return null;
  const requested = row.extraInputs?.requestedAmount;
  const faucet = row.extraInputs?.requestedFaucetId;
  if (typeof requested !== 'bigint' || requested <= 0n || typeof faucet !== 'string') return null;
  const claims = completed.filter(
    claim =>
      claim.type === 'consume' &&
      claim.extraInputs?.swapOrderTxId === row.id &&
      compareAccountIds(claim.accountId, row.accountId)
  );
  if (claims.some(claim => claim.extraInputs?.swapSettleKind === 'reclaim')) return null;
  const notes = new Set<string>();
  const txIds: string[] = [];
  const orderTxId = normalizeBadgeTxId(row.transactionId);
  if (orderTxId) txIds.push(orderTxId);
  const received = claims.reduce((total, claim) => {
    if (
      claim.extraInputs?.swapSettleKind !== 'settle' ||
      !compareAccountIds(claim.faucetId ?? '', faucet) ||
      !claim.amount
    )
      return total;
    const ids = (claim.noteIds ?? (claim.noteId ? [claim.noteId] : [])).map(id => id.toLowerCase().replace(/^0x/, ''));
    if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => notes.has(id))) return total;
    if (claim.amount <= 0n) return total;
    ids.forEach(id => notes.add(id));
    const claimTxId = normalizeBadgeTxId(claim.transactionId);
    if (claimTxId && !txIds.includes(claimTxId)) txIds.push(claimTxId);
    return total + claim.amount;
  }, 0n);
  if (received < requested) return null;
  const rawOrder = row.extraInputs?.orderId;
  const orderId = typeof rawOrder === 'string' || typeof rawOrder === 'bigint' ? String(rawOrder) : undefined;
  return { txIds, orderId };
}

function evaluateRowForBadge(
  badge: BadgeId,
  row: ITransaction,
  accounts: readonly string[],
  completed: readonly ITransaction[],
  now: number,
  buildWitness: boolean
): { qualified: true; witness: BadgeWitness | null } | { qualified: false } {
  if (!BADGE_EVIDENCE_TYPES[badge].includes(row.type) || !row.amount || row.amount <= 0n) {
    return { qualified: false };
  }
  switch (badge) {
    case 'first-send': {
      const ok =
        row.type === 'send' &&
        Boolean(row.secondaryAccountId) &&
        !row.dappOrigins?.length &&
        !accounts.some(account => compareAccountIds(account, row.secondaryAccountId ?? ''));
      if (!ok) return { qualified: false };
      if (!buildWitness) return { qualified: true, witness: null };
      const txId = normalizeBadgeTxId(row.transactionId);
      return { qualified: true, witness: txId ? { transactionIds: [txId], verifiedAt: now } : null };
    }
    case 'first-deposit': {
      const provider = row.extraInputs?.provider;
      const ok =
        row.type === 'bridged-receive' &&
        row.extraInputs?.phase === 'received' &&
        !borrowLinkOf(row) &&
        (provider === undefined || isBadgeBridgeProvider(provider));
      if (!ok) return { qualified: false };
      if (!buildWitness) return { qualified: true, witness: null };
      const txId = normalizeBadgeTxId(row.transactionId);
      if (!txId) return { qualified: true, witness: null };
      return {
        qualified: true,
        witness: isBadgeBridgeProvider(provider)
          ? { transactionIds: [txId], bridgeProvider: provider, verifiedAt: now }
          : { transactionIds: [txId], verifiedAt: now }
      };
    }
    case 'first-swap': {
      const swap = swapQualifies(row, completed);
      if (!swap) return { qualified: false };
      if (!buildWitness || !swap.txIds.length) return { qualified: true, witness: null };
      const requested = row.extraInputs?.requestedFaucetId;
      const offered = row.faucetId;
      const witness: BadgeWitness =
        swap.orderId && typeof offered === 'string' && offered && typeof requested === 'string' && requested
          ? {
              transactionIds: swap.txIds,
              swap: { orderId: swap.orderId, offeredFaucetId: offered, requestedFaucetId: requested },
              verifiedAt: now
            }
          : { transactionIds: swap.txIds, verifiedAt: now };
      return { qualified: true, witness };
    }
    case 'miniapp-explorer': {
      if (!isBurnerShieldEnabled() || !hasDeliveredShieldFunding(row)) return { qualified: false };
      if (!buildWitness) return { qualified: true, witness: null };
      const txId = normalizeBadgeTxId(row.transactionId);
      return { qualified: true, witness: txId ? { transactionIds: [txId], verifiedAt: now } : null };
    }
    default:
      return { qualified: false };
  }
}

function evaluateBadgesFromHistory(
  rows: readonly ITransaction[],
  accounts: readonly string[],
  wanted: readonly BadgeId[],
  verifiedAt: number,
  buildWitness: boolean
): { badges: BadgeId[]; witnesses: Partial<Record<BadgeId, BadgeWitness>> } {
  const completed = completedEligibleRows(rows, accounts);
  const badges: BadgeId[] = [];
  const witnesses: Partial<Record<BadgeId, BadgeWitness>> = {};
  for (const badge of wanted) {
    let matched = false;
    for (const row of completed) {
      const evaluation = evaluateRowForBadge(badge, row, accounts, completed, verifiedAt, buildWitness);
      if (!evaluation.qualified) continue;
      if (!matched) {
        badges.push(badge);
        matched = true;
      }
      if (!buildWitness) break;
      if (evaluation.witness) {
        witnesses[badge] = evaluation.witness;
        break;
      }
    }
  }
  return { badges, witnesses };
}

/** Read completed history without an SDK request or a current balance snapshot. */
export function badgesFromHistory(
  rows: readonly ITransaction[],
  accounts: readonly string[],
  wanted: readonly BadgeId[]
): BadgeId[] {
  return evaluateBadgesFromHistory(rows, accounts, wanted, 0, false).badges;
}

export interface BadgeBackfillSource {
  readAwards(): Promise<readonly BadgeId[]>;
  readTransactions(wanted: readonly BadgeId[]): Promise<ITransaction[]>;
  accounts: readonly string[];
  isCurrent(): boolean;
  mergeAwards(
    additions: readonly BadgeId[],
    current: () => boolean,
    witnesses?: Partial<Record<BadgeId, BadgeWitness>>
  ): Promise<void>;
}

/** Read the saved awards first. Read history only for badges that are still missing. */
export async function backfillWalletBadges(source: BadgeBackfillSource): Promise<void> {
  const earned = readEarnedBadges(await source.readAwards());
  const wanted = getIssuableBadges().filter(badge => !earned.includes(badge));
  if (!wanted.length || !source.isCurrent()) return;
  const rows = await source.readTransactions(wanted);
  if (!source.isCurrent()) return;
  const { badges: additions, witnesses } = evaluateBadgesFromHistory(rows, source.accounts, wanted, Date.now(), true);
  if (additions.length) {
    const onlyMiniapp = additions.length === 1 && additions[0] === 'miniapp-explorer';
    const canCommit = onlyMiniapp ? () => source.isCurrent() && isBurnerShieldEnabled() : source.isCurrent;
    if (hasAnyBadgeWitness(witnesses)) {
      await source.mergeAwards(additions, canCommit, witnesses);
    } else {
      await source.mergeAwards(additions, canCommit);
    }
  }
}
