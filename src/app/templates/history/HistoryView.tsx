import React, { memo, RefObject, useMemo } from 'react';

import classNames from 'clsx';
import { format } from 'date-fns';
import { AnimatePresence, motion, type Transition, useIsPresent, useReducedMotion, type Variants } from 'framer-motion';
import { useTranslation } from 'react-i18next';
import InfiniteScroll from 'react-infinite-scroller';

import { guardianEndpointDisplayName } from 'app/hooks/useCurrentGuardianEndpoint';
import guardianSwitchAvatarUrl from 'app/icons/guardian-switch-avatar.webp';
import { ReactComponent as PendingIcon } from 'app/icons/rotate.svg';
import { Icon, IconName } from 'app/icons/v2';
import { ReactComponent as FailedCrossIcon } from 'app/icons/v2/failed-cross.svg';
import { ReactComponent as SwapIcon } from 'app/icons/v2/swap.svg';
import { useSettleLayoutTransition, useTabShownAgain } from 'app/layouts/page-active';
import { ActivityRow, ActivityRowProps, Card, Spinner, Status } from 'components/ui';
import { EmptyState } from 'components/ui/EmptyState';
import { outlineSurfaceClassName } from 'components/ui/surfaces';
import { TextAction } from 'components/ui/TextAction';
import { UnreadDot } from 'components/ui/UnreadDot';
import { durations, easings, tabBarSwap } from 'lib/animation';
import { useFilteredContacts } from 'lib/miden/front/use-filtered-contacts.hook';
import { useSdkWasmReady } from 'lib/miden/front/use-sdk-wasm-ready';
import { isUnconfirmedRotation } from 'lib/miden/guardian/rotation-verdict';
import { buildContactKeyMap, lookupContactByAddress } from 'lib/miden/transaction/recipient';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { markActivityRead, useActivityReadState } from 'lib/settings/activity-read';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { navigate } from 'lib/woozie';

import { type ActivityCounterpartyName, activityDappCounterpartyName } from './activityGroups';
import { historyEntryUnreadKey, isHistoryEntryUnread } from './activityUnread';
import { borrowEntryTitleKey, borrowRowAmount } from './borrowRow';
import { historyEntryActionTitle } from './guardianHistoryLabels';
import HistoryItem from './HistoryItem';
import { HistoryEntryType, IHistoryEntry, midenNameRowTitle } from './IHistoryEntry';
import type { PendingActivityItem } from './PendingActivityCard';
import { useReceiptRows } from './receipt-flight';
import { isAppTransaction, isGuardianOp } from './TransactionIcon';
import {
  bridgeInRowDisplay,
  type BridgeRowDisplay,
  bridgeRowDisplay,
  bridgeBadgeStatusOf,
  hasOwnBridgeBadge,
  earnDepositSettlementOf,
  formatMoneyAmount,
  isBridgeInEntry,
  isEarnWithdrawEntry,
  isFaucetRequest,
  isReceiveEntry
} from './transactionUtils';
import { useNearIntentsExpiryRender } from './useNearIntentsExpiryRender';

const NO_HISTORY_ENTRIES: readonly IHistoryEntry[] = [];

type HistoryViewProps = {
  entries: IHistoryEntry[];
  counterpartyNameOf?: ActivityCounterpartyName;
  initialLoading: boolean;
  hideLoadingSpinner?: boolean;
  loadMore: (page: number) => Promise<void>;
  hasMore: boolean;
  scrollParentRef?: RefObject<HTMLDivElement>;
  /** Set on a token-scoped view (Token Detail); signs swap rows by side. */
  tokenId?: string;
  fullHistory?: boolean;
  centerEmptyState?: boolean;
  /** Replaces the generic "no transactions" card in the centred empty state, for a filter with its own copy. */
  emptyState?: React.ReactNode;
  /**
   * `row`: every settled row sits in one outlined card and carries its own date under the amount, with a
   * status only while there is something to say (never "Confirmed"), for the short list under Token
   * Detail's own heading. Claims waiting for the user keep their own cards, above it.
   */
  dateStyle?: 'header' | 'row';
  pendingItems?: PendingActivityItem[];
  renderPendingItem?: (item: PendingActivityItem) => React.ReactNode;
  /** The most rows the timeline draws, counted after the claim cards are merged in. */
  maxRows?: number;
  /** A read the list needs failed: with no rows to show, say so instead of "no activity". */
  loadError?: boolean;
  /** Re-runs whichever read is running; backs the load-error card's Retry. */
  onRetry?: () => void;
  className?: string;
};

type TimelineEntry = IHistoryEntry & { pendingActivity?: PendingActivityItem };

function groupEntriesByDate(entries: TimelineEntry[]): Map<number, TimelineEntry[]> {
  const groups = new Map<number, TimelineEntry[]>();
  for (const entry of entries) {
    // A timestamp that isn't a usable number yields an Invalid Date, and
    // `DateSeparator` formats the group key with date-fns, which THROWS on one —
    // so a single bad row would take down the entire list rather than just
    // itself. Group those under today instead; the row is still listed.
    // `Number.isFinite` alone is not enough: 1e300 is finite but overflows the
    // Date range, and the result is an Invalid Date all the same. Build the date
    // first and test THAT, which is the only thing date-fns actually sees.
    const candidate = new Date(entry.timestamp * 1000);
    const d = Number.isFinite(candidate.getTime()) ? candidate : new Date();
    const key =
      entry.pendingActivity && !Number.isFinite(candidate.getTime())
        ? -1
        : new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const existing = groups.get(key);
    if (existing) existing.push(entry);
    else groups.set(key, [entry]);
  }
  return groups;
}

/** A row's own short date, the year only when it is not this year. Nothing for a time that is not a date. */
function rowDate(timestamp: number): string | undefined {
  const d = new Date(timestamp * 1000);
  if (!Number.isFinite(d.getTime())) return undefined;
  return format(d, d.getFullYear() === new Date().getFullYear() ? 'MMM d' : 'MMM d, yyyy');
}

/** Whether an amount is in the page's own token, which the page already names. */
function isPageToken(entry: IHistoryEntry, tokenId: string | undefined, symbol: string | undefined): boolean {
  if (!tokenId || symbol === undefined) return false;
  return [
    { faucetId: entry.faucetId, token: entry.token },
    { faucetId: entry.requestedFaucetId, token: entry.requestedToken },
    ...(entry.extraAmounts ?? [])
  ].some(line => line.faucetId === tokenId && line.token === symbol);
}

const DateSeparator: React.FC<{ dateMs: number }> = ({ dateMs }) => {
  const d = new Date(dateMs);
  const longDate = format(d, 'MMMM d, yyyy');
  const day = format(d, 'EEEE');
  return (
    <div className="flex items-center justify-between font-heading font-extrabold text-ink dark:text-pure-white text-base leading-[100%]">
      <span className="">{longDate}</span>
      <span className="text-muted">{day}</span>
    </div>
  );
};

/**
 * The row of a Borrow trip: what the trip is for, and what it moved on Miden. The route of the bridge under it is not
 * shown. `closedBg` is set when the trip brought nothing.
 */
function buildBorrowRowProps(
  entry: IHistoryEntry,
  title: string,
  display: BridgeRowDisplay,
  closedBg: string | undefined,
  now: number
) {
  const moved = borrowRowAmount(entry, display);
  const amount: ActivityRowProps['amount'] = moved && { ...moved, preformatted: true };
  return {
    icon: closedBg ? (
      <Icon name={IconName.Close} size="sm" fill="currentColor" />
    ) : (
      <Icon name={IconName.Earn} size="sm" className="[&_path]:fill-pure-white [&_path]:stroke-pure-white" />
    ),
    iconBg: closedBg ?? 'bg-tx-borrow',
    title,
    subtitle: undefined,
    amount,
    status: hasOwnBridgeBadge(entry) ? bridgeBadgeStatusOf(entry, now) : display.status
  };
}

// Map an IHistoryEntry to the visual props ActivityRow expects: icon glyph,
// colored square background, amount string with sign, and status pill (dot +
// label). Faucet requests get their own dark-blue glyph regardless of icon.
function buildRowProps(
  bridgeConfig: BridgeConfigSnapshot,
  entry: IHistoryEntry,
  t: (k: string, opts?: Record<string, unknown>) => string,
  tokenId?: string,
  counterpartyNameOf?: ActivityCounterpartyName,
  now = Date.now()
) {
  // Bridge rows get a dedicated swap-style layout: "Bridge IN → OUT" / "Via
  // <provider> → <network>" / output amount / status dot. The Miden-side icon
  // (SEND) and signed amount don't apply. Bridge-in consumes (auto-consumed
  // EVM→Miden deposits) reuse the same layout with the direction flipped.
  // A user-cancelled bridge falls through to the plain cancelled row below, and an
  // unconfirmed one (#1250 F-024) falls through to the plain not-confirmed row.
  if (
    !entry.guardianRecovered &&
    !entry.isCancelled &&
    !entry.isUnconfirmed &&
    (entry.txType === 'bridged-send' || isBridgeInEntry(entry))
  ) {
    const bridgeIn = entry.txType !== 'bridged-send';
    const d = bridgeIn ? bridgeInRowDisplay(bridgeConfig, entry, now) : bridgeRowDisplay(bridgeConfig, entry);
    const closed = d.status === 'failed' || d.status === 'expired';
    // An expired deposit got no funds, so nothing failed: the grey of a cancelled row, not the red of a failure.
    const closedBg = d.status === 'expired' ? 'bg-tx-other' : 'bg-status-negative';
    const borrowTitleKey = borrowEntryTitleKey(entry);
    if (borrowTitleKey) return buildBorrowRowProps(entry, t(borrowTitleKey), d, closed ? closedBg : undefined, now);
    return {
      icon: closed ? <Icon name={IconName.Close} size="sm" fill="currentColor" /> : <SwapIcon className="w-5 h-5" />,
      iconBg: closed ? closedBg : 'bg-tx-bridge',
      title:
        entry.bridgeProvider === 'usdcx'
          ? t('usdcxBurnTitle')
          : t('bridgeRowTitle', { from: d.inLabel, to: d.outLabel }),
      subtitle: t('bridgeRowVia', { provider: d.providerLabel, network: d.network }),
      amount: d.outAmount
        ? {
            value: `${bridgeIn ? '+' : ''}${d.outAmount} ${d.outLabel}`,
            direction: bridgeIn ? ('positive' as const) : ('neutral' as const),
            // `bridgeRowDisplay` and `bridgeInRowDisplay` already formatted it; the row must not round it again.
            preformatted: true
          }
        : undefined,
      status: hasOwnBridgeBadge(entry) ? bridgeBadgeStatusOf(entry, now) : d.status
    };
  }

  // Smart Withdraw row: "Withdraw from Earn" / "Via Epoch → Miden" with a
  // positive incoming amount and a phase-driven status dot (Redeeming →
  // Delivering → Received, or Failed). Reuses the bridge status tones.
  if (!entry.isCancelled && !entry.isUnconfirmed && isEarnWithdrawEntry(entry)) {
    const phase = entry.earnWithdrawPhase ?? 'redeeming';
    const failed = phase === 'failed';
    return {
      icon: failed ? (
        <FailedCrossIcon className="w-3.5 h-3.5" />
      ) : (
        <Icon name={IconName.Earn} size="sm" className="[&_path]:fill-pure-white [&_path]:stroke-pure-white" />
      ),
      iconBg: failed ? 'bg-status-negative' : 'bg-tx-earn',
      title: t('earnWithdrawRowTitle'),
      subtitle: t('earnWithdrawRowVia'),
      amount:
        failed || entry.amount === undefined
          ? undefined
          : {
              value: `+${entry.amount}`,
              symbol: entry.token,
              direction: 'positive' as const,
              // `earnWithdrawAmountFields` already formatted it; the row must not round it again.
              preformatted: true
            },
      // Each withdraw phase is a status of its own: Redeeming, Delivering, Received, Failed.
      status: phase
    };
  }

  const faucet = isFaucetRequest(entry);
  const icon = entry.transactionIcon ?? 'DEFAULT';
  // Checked ahead of cancelled and failed everywhere this row is drawn (#1250): the row's
  // outcome is unknown, which is neither of those two settled states.
  const isUnconfirmed = entry.isUnconfirmed === true;
  const isCancelled = !isUnconfirmed && entry.isCancelled === true;
  const isFailed = !isUnconfirmed && !isCancelled && (icon === 'FAILED' || entry.message === 'Transaction failed');

  let iconNode: React.ReactNode;
  // `page`, not a grey: the row sits on `fill`, where a grey circle all but disappears.
  let iconBg = 'bg-page';
  let amountDirection: 'positive' | 'negative' | 'neutral' = 'neutral';

  // Glyphs mirror the home action-bar logos (Send / Receive / Earn / Swap),
  // rendered white over their own hue (set as `iconBg`). The source SVGs ship
  // with hardcoded fills/strokes, so force them white via `[&_path]:*` here.
  if (isUnconfirmed) {
    // The pending tone, not the grey cancelled or red failed look: the wallet cannot
    // tell this row apart from one that may still land.
    iconNode = <PendingIcon className="w-3.5 h-3.5 text-pure-white [&_path]:fill-pure-white" />;
    iconBg = 'bg-status-pending';
  } else if (isCancelled) {
    iconNode = <FailedCrossIcon className="w-3.5 h-3.5" />;
    iconBg = 'bg-tx-other';
  } else if (faucet) {
    iconNode = <Icon name={IconName.Faucet} size="sm" className="[&_path]:fill-pure-white" fill="currentColor" />;
    iconBg = 'bg-tx-faucet';
    amountDirection = 'positive';
  } else if (isFailed) {
    iconNode = <FailedCrossIcon className="w-3.5 h-3.5" />;
    iconBg = 'bg-status-negative';
  } else if (entry.txType === 'switch-guardian') {
    // A full avatar (ring, cream disc and the Guardian robot), drawn as an image so the row's
    // 16px glyph sizing does not shrink it.
    iconNode = <img src={guardianSwitchAvatarUrl} alt="" className="h-10 w-10 rounded-full border border-hairline" />;
    iconBg = 'bg-page';
  } else if (isGuardianOp(entry.txType)) {
    iconNode = <Icon name={IconName.Key} size="sm" fill="currentColor" className="text-pure-white" />;
    iconBg = 'bg-tx-bridge';
  } else if (entry.txType === 'register-name') {
    // Same glyph and colour as `TransactionIcon`: the row pays for a name.
    iconNode = <Icon name={IconName.User} size="sm" className="[&_path]:fill-pure-white" />;
    iconBg = 'bg-accent-primary';
    amountDirection = 'negative';
  } else if (icon === 'RECEIVE') {
    iconNode = <Icon name={IconName.Receive} size="sm" className="text-pure-white" />;
    iconBg = 'bg-tx-received';
    amountDirection = 'positive';
  } else if (icon === 'SEND') {
    iconNode = <Icon name={IconName.Send} size="sm" className="[&_path]:fill-pure-white" />;
    iconBg = 'bg-tx-sent';
    amountDirection = 'negative';
  } else if (icon === 'SWAP') {
    iconNode = <Icon name={IconName.Convert} size="sm" className="[&_path]:stroke-pure-white" />;
    iconBg = 'bg-tx-swap';
    amountDirection = 'neutral';
  } else if (icon === 'MINT') {
    iconNode = <Icon name={IconName.Earn} size="sm" className="[&_path]:fill-pure-white [&_path]:stroke-pure-white" />;
    iconBg = 'bg-tx-earn';
    amountDirection = 'positive';
  } else if (entry.txType === 'earn-deposit') {
    // Position deposits carry a DEFAULT icon — tag them with the Earn glyph, or a red
    // cross when the lending leg settled `failed` so the row icon agrees with the red
    // "Failed" status chip (`status`, from earnDepositSettlementOf below) for that same state.
    const earnFailed = earnDepositSettlementOf(entry) === 'failed';
    iconNode = earnFailed ? (
      <FailedCrossIcon className="w-3.5 h-3.5" />
    ) : (
      <Icon name={IconName.Earn} size="sm" className="[&_path]:fill-pure-white [&_path]:stroke-pure-white" />
    );
    iconBg = earnFailed ? 'bg-status-negative' : 'bg-tx-earn';
    amountDirection = 'negative';
  } else if (isAppTransaction(entry)) {
    iconNode = <Icon name={IconName.Apps} size="sm" fill="currentColor" className="text-pure-white" />;
    iconBg = 'bg-tx-bridge';
  } else {
    iconNode = <Icon name={IconName.More} size="sm" fill="currentColor" className="text-ink" />;
  }

  // Swap rows read "Swap {offered} → {requested}" with the venue as the
  // subtitle, and show the requested side (what the user receives) on the right.
  const isSwap = !faucet && !isFailed && !isCancelled && !isUnconfirmed && entry.txType === 'swap';
  const nameTitle =
    !isFailed && !isUnconfirmed && entry.type === HistoryEntryType.CompletedTransaction
      ? midenNameRowTitle(entry, t)
      : undefined;

  const title = isUnconfirmed
    ? t('notConfirmed')
    : isCancelled
      ? t('cancelled')
      : faucet
        ? t('faucetRequestTitle')
        : nameTitle
          ? nameTitle
          : isSwap && entry.token && entry.requestedToken
            ? entry.swapSettlement === 'reclaimed' || entry.swapSettlement === 'reclaiming'
              ? `${entry.token} → ${entry.requestedToken}`
              : `${t('swap')} ${entry.token} → ${entry.requestedToken}`
            : historyEntryActionTitle(entry, t);
  const placedAt = new Date(entry.timestamp * 1000);
  const swapPlacement = isSwap
    ? t('swapPlacedAt', { time: Number.isFinite(placedAt.getTime()) ? format(placedAt, 'HH:mm') : t('unknown') })
    : undefined;
  const counterparty = activityDappCounterpartyName(entry, counterpartyNameOf);
  // Only a cancelled or unconfirmed Borrow trip gets here, and its title is that state.
  const loanTitleKey = borrowEntryTitleKey(entry);
  const subtitle = loanTitleKey
    ? t(loanTitleKey)
    : entry.txType === 'switch-guardian'
      ? `${guardianEndpointDisplayName(
          entry.previousGuardianEndpoint,
          t('unknown')
        )} → ${guardianEndpointDisplayName(entry.newGuardianEndpoint, t('unknown'))}`
      : isSwap
        ? [
            entry.swapFillProgress === undefined
              ? undefined
              : `${t('amountFilled')}: ${t('swapProgressPercent', { percentage: entry.swapFillProgress })}`,
            swapPlacement
          ]
            .filter(Boolean)
            .join(' · ')
        : entry.secondaryAddress
          ? `${isReceiveEntry(entry) ? t('from') : t('to')}: ${counterparty ?? (entry.recipientName || shortAddr(entry.secondaryAddress))}`
          : undefined;

  // A swap row shows up in BOTH sides' token-scoped histories. On such a page
  // the row is read as a movement of *that* token, so show the matching side
  // and sign it: the offered token left the wallet, the requested one arrived.
  // The unscoped activity list has no side to privilege, so it keeps showing
  // the requested amount unsigned.
  const swapSide =
    isSwap && tokenId
      ? tokenId === entry.requestedFaucetId
        ? 'requested'
        : tokenId === entry.faucetId
          ? 'offered'
          : undefined
      : undefined;

  let amount: ActivityRowProps['amount'];
  const sign = amountDirection === 'positive' ? '+' : amountDirection === 'negative' ? '-' : '';
  if ((entry.txType === 'earn-deposit' || entry.txType === 'bridged-send') && entry.amount !== undefined) {
    // The amount typed, as its Review showed it: the row's generic 3-decimal pass would cut 10.6555 to 10.655. A
    // bridge-out reaches here only when cancelled, and its detail hero shows the same typed amount.
    amount = {
      value: `${sign}${formatMoneyAmount(entry.amount, 'typed')}`,
      symbol: entry.token,
      direction: amountDirection,
      preformatted: true
    };
  } else if (isSwap && (entry.swapSettlement === 'reclaimed' || entry.swapSettlement === 'reclaiming')) {
    // The quote is not a credit. Nor is the original offer proof of how much
    // returned after a partial fill. Name it as the offer, without a +/- sign.
    if (swapSide !== 'requested' && entry.amount !== undefined) {
      amount = {
        value: t('swapOfferedAmount', { amount: entry.amount }),
        symbol: entry.token,
        direction: 'neutral',
        preformatted: true
      };
    }
  } else if (swapSide === 'requested' && entry.requestedAmount) {
    amount = { value: `+${entry.requestedAmount}`, symbol: entry.requestedToken, direction: 'positive' };
  } else if (swapSide === 'offered' && entry.amount !== undefined) {
    amount = { value: `-${entry.amount.toString()}`, symbol: entry.token, direction: 'negative' };
  } else if (isSwap && entry.requestedAmount) {
    amount = { value: entry.requestedAmount, symbol: entry.requestedToken, direction: 'neutral' };
    // `entry.token` on its own is enough: a faucet that resolved only to the
    // unknown-token placeholder yields a symbol and no amount, and skipping the
    // block over that would drop the asset's NAME too — leaving a row that says
    // nothing about what moved.
  } else if (entry.amount !== undefined || entry.extraAmounts?.length || entry.token !== undefined) {
    // A batch claim spanning several faucets appends each further asset inline —
    // but only on the unscoped list. On a token page the row is read as a
    // movement of THAT token (same reasoning as `swapSide` above), so show the
    // scoped faucet's own total and nothing else: listing "+10 B" on token A's
    // page states a balance change that never touched A.
    const scopedExtra = tokenId ? entry.extraAmounts?.find(line => line.faucetId === tokenId) : undefined;
    if (scopedExtra) {
      // No amount means the faucet's decimals are unknown, so there is no honest
      // number to print — name the asset and leave the quantity out.
      amount =
        scopedExtra.amount === undefined
          ? { value: '', symbol: scopedExtra.token, direction: amountDirection }
          : { value: `${sign}${scopedExtra.amount}`, symbol: scopedExtra.token, direction: amountDirection };
    } else {
      const lines = tokenId ? [] : (entry.extraAmounts ?? []);
      // Promotion is keyed on the TOKEN, not the amount. A claim can name its
      // primary asset while having no number for it — either because the first
      // note's value was unknown (`ConsumeTransaction` leaves `amount` undefined
      // there) or because that faucet resolved only to the unknown-token
      // placeholder, whose decimals are a guess. In both cases the primary still
      // owns the headline: promoting a secondary over it would file the row
      // under faucet A while reading as a credit of B.
      //
      // Only a claim with no primary asset at all borrows one from the extras,
      // and then a quantified line is preferred — the headline is the row's one
      // prominent number, so an unquantified asset is a poor choice for it,
      // though still better than dropping every asset the claim collected.
      const [promoted, ...rest] =
        entry.token === undefined
          ? [...lines].sort((a, b) => Number(b.amount !== undefined) - Number(a.amount !== undefined))
          : [];
      const headlineValue = promoted ? promoted.amount : entry.amount?.toString();
      const headlineSymbol = promoted ? promoted.token : entry.token;

      // Nothing to state only when there is neither a primary asset nor an extra
      // to borrow; a named asset with no number is still worth a row.
      if (headlineSymbol !== undefined || headlineValue !== undefined) {
        const extra = (promoted ? rest : lines).map(line => ({
          key: line.faucetId,
          value: line.amount === undefined ? '' : `${sign}${line.amount}`,
          symbol: line.token
        }));
        amount = {
          // Empty when the scale is unknown — the sign would otherwise render
          // alone, as a bare "+" in front of the symbol.
          value: headlineValue === undefined ? '' : `${sign}${headlineValue}`,
          symbol: headlineSymbol,
          direction: amountDirection,
          extra: extra.length > 0 ? extra : undefined
        };
      }
    }
  }

  let status: Status = 'confirmed';
  if (isUnconfirmed) {
    status = 'unconfirmed';
  } else if (isCancelled) {
    status = 'cancelled';
  } else if (isFailed) {
    status = 'failed';
  } else if (
    entry.type === HistoryEntryType.PendingTransaction ||
    entry.type === HistoryEntryType.ProcessingTransaction
  ) {
    status = 'pending';
  } else if (entry.midenNameStatus) {
    status = entry.midenNameStatus;
  } else if (
    entry.txType === 'switch-guardian' &&
    entry.guardianSwitchVerdict &&
    isUnconfirmedRotation(entry.guardianSwitchVerdict)
  ) {
    // A submitted-unconfirmed rotation is Completed in the DB, which the
    // default `status` above renders as a green "Confirmed" - the one claim
    // that row cannot make.
    status = 'guardianSwitchSubmitted';
  } else if (
    !entry.guardianRecovered &&
    entry.txType === 'earn-deposit' &&
    earnDepositSettlementOf(entry) !== 'confirmed'
  ) {
    // A deposit row completes when the Miden collateral note lands, but the
    // position only exists once the solver-fulfilled Sepolia lending leg settles —
    // the badge tracks that leg, as the details page does. Deliberately checked
    // AFTER cancelled/failed/pending so a Miden-side
    // failure always wins over the lending leg's state.
    status = earnDepositSettlementOf(entry);
  } else if (isSwap && entry.paybackClaimStuck) {
    // The payout claim keeps failing while the order reads unsettled: its claims are hidden, so the swap says so.
    status = 'paybackStuck';
  } else if (isSwap && entry.swapSettlement === 'pending') {
    // A completed swap row is the single trace of the whole order (its
    // settlement consumes are suppressed) — the chip reflects settlement.
    status = 'pending';
  } else if (isSwap && entry.swapSettlement === 'reclaimed') {
    status = 'reclaimed';
  } else if (isSwap && entry.swapSettlement === 'reclaiming') {
    status = 'reclaiming';
  }

  return {
    icon: iconNode,
    iconBg,
    title,
    subtitle,
    amount,
    status
  };
}

/** A failed history read with nothing on screen: says so, with Retry, in place of "no activity". */
export const HistoryLoadErrorCard: React.FC<{ onRetry?: () => void }> = ({ onRetry }) => {
  const { t } = useTranslation();
  useUserVisibleError('tokenActivityLoadError', 'inline');
  return (
    <EmptyState
      role="alert"
      icon={IconName.ArrowUpDown}
      surface="dashed"
      title={t('tokenActivityLoadError')}
      secondaryAction={
        onRetry ? { label: t('retry'), onClick: onRetry, 'data-testid': 'history-load-retry' } : undefined
      }
      className="w-full"
      data-testid="history-load-error"
    />
  );
};

/** A failed history read under rows already on screen: they are not the whole history. */
export const HistoryLoadErrorNotice: React.FC<{ onRetry?: () => void }> = ({ onRetry }) => {
  const { t } = useTranslation();
  useUserVisibleError('tokenActivityLoadError', 'inline');
  return (
    <div
      role="alert"
      data-testid="history-load-error-notice"
      className="mb-3 flex items-center justify-between gap-3 rounded-2xl bg-fill px-4 py-3"
    >
      <span className="text-body-sm text-ink">{t('tokenActivityLoadError')}</span>
      {onRetry && (
        <TextAction onClick={onRetry} data-testid="history-load-retry">
          {t('retry')}
        </TextAction>
      )}
    </div>
  );
};

/** The wallet's one address ellipsis, shared with the Groups view so both read a row the same way. */
export function shortAddr(addr: string): string {
  if (addr.length <= 12) return addr;
  const underscoreIdx = addr.indexOf('_');
  if (underscoreIdx === -1) return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
  return `${addr.slice(0, 6)}…${addr.slice(-7)}`;
}

/** How a row, a date group or the empty card comes and goes. `custom` (from `AnimatePresence`) is "at once". */
const listItemVariants: Variants = {
  hidden: { opacity: 0 },
  shown: { opacity: 1 },
  gone: (instant: boolean) => ({
    opacity: 0,
    transition: instant ? tabBarSwap : { duration: durations.fast, ease: easings.leave }
  })
};

interface ListItemProps {
  /** Take the new state without the fade: reduced motion, or a list that changed while it was hidden. */
  instant: boolean;
  /** The item's own slide into a new place. A row leaves it out: `ActivityRow` brings its own. */
  move?: Transition;
  /** Comes in only once what leaves has gone: a card over a whole list, whose words would cross. */
  afterExit?: boolean;
  className?: string;
  children: React.ReactNode;
}

/**
 * One item of the Activity list, inside an `AnimatePresence mode="popLayout"`. One that leaves is out of the layout at
 * once, so the rest slide up over it as it fades, and one that arrives fades in as they make room. The list is an
 * `isolate`d stack, which is what puts a leaving item under its neighbours.
 */
const ListItem = React.forwardRef<HTMLDivElement, ListItemProps>(function ListItem(
  { instant, move, afterExit, className, children },
  ref
) {
  const present = useIsPresent();
  const fade: Transition = instant
    ? tabBarSwap
    : {
        duration: durations.fast,
        delay: afterExit ? durations.fast : durations.exit,
        ease: easings.easeOutCubic
      };
  const setItemRef = (node: HTMLDivElement | null) => {
    node?.toggleAttribute('inert', !present);
    if (typeof ref === 'function') ref(node);
    else if (ref) ref.current = node;
  };
  return (
    <motion.div
      ref={setItemRef}
      layout={move ? 'position' : undefined}
      variants={listItemVariants}
      initial={instant ? false : 'hidden'}
      animate="shown"
      exit="gone"
      transition={{ ...move, opacity: fade }}
      className={classNames('bg-app-bg', !present && 'pointer-events-none -z-1', className)}
      aria-hidden={!present || undefined}
    >
      {children}
    </motion.div>
  );
});

const HistoryView = memo<HistoryViewProps>(
  ({
    entries,
    counterpartyNameOf,
    initialLoading,
    hideLoadingSpinner,
    loadMore,
    hasMore,
    scrollParentRef,
    tokenId,
    fullHistory,
    centerEmptyState,
    emptyState,
    dateStyle = 'header',
    pendingItems,
    renderPendingItem,
    maxRows,
    loadError,
    onRetry,
    className
  }) => {
    const { t } = useTranslation();
    const { allContacts } = useFilteredContacts();
    const wasmReady = useSdkWasmReady();
    const contactByKey = useMemo(() => {
      void wasmReady;
      return buildContactKeyMap(allContacts, contact => contact.address);
    }, [allContacts, wasmReady]);
    // Same transition as the rows, so a date group and the rows inside it move
    // together when a filter empties part of the list.
    const layoutTransition = useSettleLayoutTransition();
    const shownAgain = useTabShownAgain();
    const instant = !!useReducedMotion() || shownAgain;
    const openReceipt = useReceiptRows();
    const readState = useActivityReadState();
    const bridgeConfig = useBridgeConfigSnapshot({ load: false });
    const timeline = useMemo<TimelineEntry[]>(() => {
      if (!pendingItems?.length) return entries;
      const pending: TimelineEntry[] = pendingItems.map(item => ({
        key: `note-${item.note.id}`,
        address: '',
        timestamp: item.note.receivedAt ?? Number.NaN,
        message: '',
        type: HistoryEntryType.PendingTransaction,
        txType: 'consume',
        pendingActivity: item
      }));
      return [...entries, ...pending]
        .sort(
          (a, b) =>
            (Number.isFinite(b.timestamp) ? b.timestamp : -Infinity) -
            (Number.isFinite(a.timestamp) ? a.timestamp : -Infinity)
        )
        .slice(0, maxRows);
    }, [entries, pendingItems, maxRows]);
    const noEntries = timeline.length === 0;
    const groupedEntries = useMemo(() => groupEntriesByDate(timeline), [timeline]);
    // The full list draws its rows here, so it draws them again at the next NEAR Intents deposit deadline. The
    // summary list draws `HistoryItem` rows, which set their own timer.
    useNearIntentsExpiryRender(fullHistory ? entries : NO_HISTORY_ENTRIES);

    const canPage = fullHistory && hasMore && scrollParentRef && !loadError && !initialLoading;
    // The full Activity list keeps its frame while it is empty, so its rows can leave and the card arrive in it.
    const inCard = dateStyle === 'row';
    const feed = Boolean(fullHistory && centerEmptyState) && !inCard;
    // A failed read with nothing to show must not read as "no activity": in every empty mode the
    // card says the load failed and offers Retry instead.
    const loadErrorCard = noEntries && loadError ? <HistoryLoadErrorCard onRetry={onRetry} /> : null;
    const emptyCard = loadErrorCard ?? emptyState ?? (
      <EmptyState surface="dashed" icon={IconName.ArrowUpDown} title={t('noOperationsFound')} className="w-full" />
    );
    if (noEntries && !canPage) {
      if (initialLoading && !loadError && hideLoadingSpinner) return null;
      // One read failing while the other still loads is already a failure worth a Retry.
      if (initialLoading && !loadError)
        return (
          <div className="flex h-8 justify-center pt-5">
            <Spinner />
          </div>
        );
      if (centerEmptyState && !feed) {
        // Sits right under the filters, at the same top offset the first date
        // group gets once the list has entries (`pt-4` on the first `dateGroups`
        // row below) — not vertically centered in the remaining tab height.
        return <div className="flex flex-col pt-4">{emptyCard}</div>;
      }
      if (!feed) {
        return (
          // Full history outside the Activity tab (the token page) sits under its own section
          // header, which already spaces it; the summary view keeps its own margin. One token's history
          // is a slot waiting to be filled, so it gets the dashed card and its own copy.
          <div className={classNames('flex flex-col justify-left', !fullHistory && 'm-4')}>
            {loadErrorCard ??
              (tokenId ? (
                <EmptyState
                  icon={IconName.ArrowUpDown}
                  surface="dashed"
                  title={t('tokenActivityEmptyTitle')}
                  description={t('tokenActivityEmptyBody')}
                  className="w-full"
                />
              ) : (
                <EmptyState
                  surface="dashed"
                  icon={IconName.ArrowUpDown}
                  title={t('noOperationsFound')}
                  className="w-full"
                />
              ))}
          </div>
        );
      }
    }

    // Rows on screen with a failed read behind them are not the whole history: say so above them.
    const loadErrorNotice = loadError && !noEntries ? <HistoryLoadErrorNotice onRetry={onRetry} /> : null;

    // Summary view (used outside the full Activity page) keeps the legacy
    // HistoryItem look — small list of recent entries, no grouping or chrome.
    if (!fullHistory) {
      return (
        <div className={classNames('w-full', 'flex flex-col', className)}>
          {loadErrorNotice}
          {entries.map((entry, index) => (
            <HistoryItem
              entry={entry}
              key={entry.key}
              fullHistory={fullHistory}
              lastEntry={index === entries.length - 1}
            />
          ))}
        </div>
      );
    }

    const renderEntry = (entry: TimelineEntry) => {
      if (entry.pendingActivity && renderPendingItem) {
        return (
          // `layout="position"`, so a pending card travels the list the way the settled
          // rows beside it do. Every other child of this group is a Framer projection
          // node (a `Card asChild` renders onto `ActivityRow`, which is one) and the
          // pending card was the single exception: a plain div. It therefore JUMPED to
          // its new place while the `ActivityRow` inside it — a projection node of its
          // own — slid there, tearing the header row out of its own card for the length
          // of a filter change; and it was the one child the group's `layout` squashed
          // instead of scale-correcting while the group resized.
          // POSITION, never full `layout`: the card's height changes when its disclosure
          // opens, and full `layout` would animate that box — putting back, one level up,
          // the height tween `PendingActivityCard` just dropped. Position-only snaps the
          // size and animates the move alone.
          <motion.div
            layout="position"
            transition={layoutTransition}
            key={entry.key}
            data-pending-note-id={entry.pendingActivity.note.id}
          >
            {renderPendingItem(entry.pendingActivity)}
          </motion.div>
        );
      }
      const contact = lookupContactByAddress(contactByKey, entry.secondaryAddress);
      const props = buildRowProps(
        bridgeConfig,
        { ...entry, recipientName: entry.recipientName || contact?.name },
        t,
        tokenId,
        counterpartyNameOf
      );
      const unread = isHistoryEntryUnread(readState, entry);
      const row = (
        <ActivityRow
          entryKey={entry.key}
          testId="activity-row"
          icon={props.icon}
          iconBg={props.iconBg}
          title={props.title}
          subtitle={props.subtitle}
          amount={
            inCard && props.amount && isPageToken(entry, tokenId, props.amount.symbol) && props.amount.value
              ? { ...props.amount, symbol: undefined }
              : props.amount
          }
          status={inCard && props.status === 'confirmed' ? undefined : props.status}
          appearance={inCard ? 'list' : 'card'}
          timestamp={inCard ? rowDate(entry.timestamp) : undefined}
          className={inCard ? 'px-4 py-3.5' : undefined}
          // The row is read the moment its detail is opened — not when the tab is,
          // the way an inbox does not read its messages when you open it.
          leading={
            <UnreadDot
              unread={unread}
              placement={inCard ? 'row' : 'corner'}
              label={t('activityUnread')}
              data-testid={unread ? 'activity-row-unread' : undefined}
            />
          }
          carryValue={entry.txId}
          onClick={
            entry.txId
              ? row => {
                  markActivityRead(historyEntryUnreadKey(entry), entry.timestamp);
                  if (entry.txId) openReceipt(entry.txId, row);
                  navigate(`/history-details/${entry.txId}`);
                }
              : undefined
          }
        />
      );
      if (inCard) return row;
      return (
        <Card
          key={entry.key}
          asChild
          surface="outline"
          padding="row"
          pressable={Boolean(entry.txId)}
          className="relative"
        >
          {row}
        </Card>
      );
    };

    // One filter's card gives way to the next one's; the query typed into a search only changes its own card.
    const emptyKey = loadErrorCard ? 'error' : React.isValidElement(emptyState) ? emptyState.key : 'all';
    const dateGroups = Array.from(groupedEntries.entries());
    const claims = timeline.filter(entry => entry.pendingActivity && renderPendingItem);
    const settled = timeline.filter(entry => !(entry.pendingActivity && renderPendingItem));

    const list = inCard ? (
      <div data-testid="history-view" className="flex flex-col gap-3">
        {claims.map(renderEntry)}
        {settled.length > 0 && (
          <div className={classNames('rounded-2xl', outlineSurfaceClassName)} data-testid="history-card">
            {settled.map((entry, index) => (
              <React.Fragment key={entry.key}>
                {index > 0 && <div aria-hidden="true" className="mx-4 h-px bg-hairline" />}
                {renderEntry(entry)}
              </React.Fragment>
            ))}
          </div>
        )}
      </div>
    ) : (
      <div data-testid="history-view" className="relative isolate flex flex-col">
        {/* Each row is a layout-animated Framer element (`ActivityRow`), and
            `layout="position"` on the date group moves the groups below into the
            space a removed row leaves, while the row that left fades beneath them
            and a new one fades in (`ListItem`). Position-only, because
            a full `layout` would also scale this group and Framer cannot correct a
            radius that lives in a class rather than `style` - the row below passes
            exactly such a radius. A layout animation cannot play on a fresh mount -
            the node's first measurement IS the mount - so this does not replay when
            a filter change rebuilds the list; only the rows that survive the change
            move. */}
        <AnimatePresence initial={false} mode="popLayout" custom={instant}>
          {noEntries ? (
            <ListItem
              key={canPage ? 'loading' : `empty-${emptyKey}`}
              instant={instant}
              afterExit
              className="flex flex-col pt-4"
            >
              {canPage ? <Spinner className="self-center" /> : emptyCard}
            </ListItem>
          ) : (
            dateGroups.map(([dateMs, dateEntries], index) => (
              <ListItem
                key={dateMs}
                instant={instant}
                move={layoutTransition}
                className={classNames('flex flex-col gap-3 py-3', index === 0 && 'pt-4')}
              >
                {dateMs === -1 ? (
                  <span className="font-heading font-extrabold text-ink text-base">{t('activityDateUnavailable')}</span>
                ) : (
                  <DateSeparator dateMs={dateMs} />
                )}
                <div className="relative isolate flex flex-col gap-3">
                  <AnimatePresence initial={false} mode="popLayout" custom={instant}>
                    {dateEntries.map(entry => (
                      <ListItem key={entry.key} instant={instant}>
                        {renderEntry(entry)}
                      </ListItem>
                    ))}
                  </AnimatePresence>
                </div>
              </ListItem>
            ))
          )}
        </AnimatePresence>
      </div>
    );

    return (
      <div className={classNames('w-full pb-6 flex flex-col', className)}>
        {loadErrorNotice}
        {scrollParentRef ? (
          <InfiniteScroll
            // The scroller checks for a page in this commit's layout phase, and History's loadMore sets
            // state before it awaits, so in the commit that shows the tab again it would re-render the
            // list before framer reads the swap above. Deferred to a microtask, it runs after that read
            // and loads the same page (#1198).
            loadMore={shownAgain ? (page: number) => queueMicrotask(() => void loadMore(page)) : loadMore}
            hasMore={noEntries ? Boolean(canPage) : hasMore}
            useWindow={false}
            getScrollParent={() => scrollParentRef.current}
          >
            {noEntries && !feed ? <Spinner /> : list}
          </InfiniteScroll>
        ) : (
          list
        )}
      </div>
    );
  }
);

export default HistoryView;
