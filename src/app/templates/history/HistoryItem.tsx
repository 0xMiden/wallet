import React, { FC, memo, useCallback } from 'react';

import classNames from 'clsx';
import { useTranslation } from 'react-i18next';

import AddressShortView from 'app/atoms/AddressShortView';
import { useAppEnv } from 'app/env';
import { ExploreSelectors } from 'app/pages/Explore.selectors';
import { Button, ButtonVariant } from 'components/Button';
import { StatusBadge } from 'components/ui/StatusBadge';
import { TokenAmount } from 'components/ui/TokenAmount';
import { isMobile } from 'lib/platform';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { Link } from 'lib/woozie';

import { borrowEntryTitleKey, borrowRowAmount } from './borrowRow';
import { guardianRecoveredActionKey, historyEntryActionTitle } from './guardianHistoryLabels';
import { HistoryEntryType, IHistoryEntry, midenNameRowTitle } from './IHistoryEntry';
import TransactionIcon from './TransactionIcon';
import {
  bridgeInRowDisplay,
  bridgeRowDisplay,
  bridgeBadgeStatusOf,
  hasOwnBridgeBadge,
  earnDepositSettlementOf,
  isBridgeInEntry,
  isEarnWithdrawEntry,
  isFaucetRequest,
  isReceiveEntry
} from './transactionUtils';
import { useEpochReturnState } from './useEpochReturnState';
import { useNearIntentsExpiryRender } from './useNearIntentsExpiryRender';

type HistoryItemProps = {
  entry: IHistoryEntry;
  fullHistory?: boolean;
  className?: string;
  lastEntry?: boolean;
};

const HistoryContent: FC<HistoryItemProps> = ({ fullHistory, entry, lastEntry }) => {
  const { t } = useTranslation();
  const { compact } = useAppEnv();
  const isReceive = isReceiveEntry(entry);
  const isFaucet = isFaucetRequest(entry);

  const handleCancelClick = useCallback(
    (e: React.MouseEvent<HTMLButtonElement, MouseEvent>) => {
      e.preventDefault();
      e.stopPropagation();
      entry.cancel?.();
    },
    [entry]
  );

  // An unconfirmed bridge or earn-withdraw row falls through to the plain not-confirmed row below
  // (#1250 F-024), the same way HistoryView's list keeps it out of the bridge/earn layout.
  if (!entry.guardianRecovered && !entry.isUnconfirmed && (entry.txType === 'bridged-send' || isBridgeInEntry(entry))) {
    return <BridgeRowContent entry={entry} fullHistory={fullHistory} lastEntry={lastEntry} />;
  }

  if (!entry.isUnconfirmed && isEarnWithdrawEntry(entry)) {
    return <EarnWithdrawRowContent entry={entry} fullHistory={fullHistory} lastEntry={lastEntry} />;
  }

  // A Smart Deposit row is Completed once the Miden collateral note lands, but
  // the position only exists once the Sepolia lending leg settles — surface that
  // leg while it is still pending or has failed (settled reads as the plain row).
  // Never on a cancelled or Miden-failed row: that failure is the real story.
  const settlement =
    !entry.guardianRecovered &&
    entry.txType === 'earn-deposit' &&
    !entry.isCancelled &&
    entry.transactionIcon !== 'FAILED'
      ? earnDepositSettlementOf(entry)
      : 'confirmed';
  const depositSettlement = settlement === 'confirmed' ? undefined : settlement;

  const nameTitle =
    entry.type === HistoryEntryType.CompletedTransaction &&
    entry.transactionIcon !== 'FAILED' &&
    !entry.isCancelled &&
    !entry.isUnconfirmed
      ? midenNameRowTitle(entry, t)
      : undefined;
  const title = entry.guardianRecovered
    ? t(
        guardianRecoveredActionKey(entry.txType, {
          reclaimed: entry.guardianReclaimed,
          hotKeyAdded: entry.hotKeyAdded,
          revokedSignerCommitment: entry.revokedSignerCommitment
        })
      )
    : isFaucet
      ? t('faucetRequest')
      : entry.isUnconfirmed
        ? t('notConfirmed')
        : (nameTitle ??
          (entry.message === 'Transaction failed'
            ? t('transactionFailedNotificationTitle')
            : historyEntryActionTitle(entry, t)));
  return (
    <div
      className={classNames(
        'w-full flex items-center gap-3 py-4 cursor-pointer transition-colors duration-200 hover:bg-fill-pressed',
        !lastEntry && 'border-b',
        fullHistory && !lastEntry ? 'border-b-border-card border-b-[0.27px]' : ''
      )}
    >
      {/* Icon */}
      <div
        className="flex items-center justify-center shrink-0 rounded-[10px]  bg-transparent text-primary-500"
        style={{ width: 40, height: 40 }}
      >
        <TransactionIcon entry={entry} size="sm" />
      </div>

      {/* Content */}
      <div className="flex flex-col grow min-w-0">
        <span className="text-ink font-medium truncate text-sm leading-none">{title}</span>

        {entry.secondaryAddress && !entry.borrow && (
          <span className="flex min-w-0 gap-0.5 text-xs text-muted">
            <p className="shrink-0 font-medium">{`${isReceive ? t('from') : t('to')}: `}</p>
            <span className="min-w-0 truncate">
              <AddressShortView address={entry.secondaryAddress} trim={isMobile() || compact} />
            </span>
          </span>
        )}
      </div>

      {/* Amount: capped at half the row, each line truncating, so a long amount or token name cannot
          push the title out of the row. A truncated line clips to its box, so `leading-tight`, not
          `leading-none`, which would cut off descenders. */}
      {entry.amount !== undefined && (
        <div className="flex shrink-0 max-w-1/2 flex-col items-end">
          <TokenAmount
            amount={entry.amount.toString()}
            prefix={entry.bridgeInWalletReplyUnconfirmed ? undefined : isReceive ? '+' : '-'}
            rounding={isReceive ? 'down' : 'up'}
            className={classNames(
              'max-w-full truncate font-heading text-sm font-medium leading-tight',
              entry.bridgeInWalletReplyUnconfirmed
                ? 'text-ink'
                : isReceive
                  ? 'text-positive-tint-ink'
                  : 'text-negative-tint-ink'
            )}
          />
          {entry.token && (
            <span className="max-w-full truncate font-heading text-sm text-muted font-medium leading-tight">
              {entry.token}
            </span>
          )}
        </div>
      )}

      {/* Sepolia lending-leg status (Smart Deposit, while unsettled) */}
      {depositSettlement && (
        <StatusBadge status={depositSettlement} className="shrink-0" data-testid="earn-deposit-status" />
      )}

      {/* Cancel button for pending */}
      {entry.cancel && (
        <Button
          variant={ButtonVariant.Ghost}
          className="h-auto w-auto max-w-none p-1 border-0 rounded-md shrink-0"
          onClick={handleCancelClick}
          data-testid={ExploreSelectors.CancelTransaction}
        >
          <span className="text-xs text-negative-ink">{t('cancel')}</span>
        </Button>
      )}
    </div>
  );
};

/**
 * Bridge row: "Bridge IN → OUT" with a "Via <provider> → <network>" subtitle,
 * the destination amount, and a Pending/Confirmed `StatusBadge` — matching the
 * swap-style design. Covers `bridged-send` rows and bridge-in consumes (the
 * direction-flipped EVM→Miden deposit). Distinct from the generic send/receive
 * row, which shows a signed Miden amount + from/to address.
 */
const BridgeRowContent: FC<Pick<HistoryItemProps, 'entry' | 'fullHistory' | 'lastEntry'>> = ({
  entry,
  fullHistory,
  lastEntry
}) => {
  const { t } = useTranslation();
  const epochReturn = useEpochReturnState(entry, entry.address, entry.restoredFromBackup === true);
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  // The row is memoized, so it sets its own timer for the deadline of a NEAR Intents deposit.
  useNearIntentsExpiryRender([entry]);
  const now = Date.now();
  const display =
    entry.txType === 'bridged-send'
      ? bridgeRowDisplay(bridgeConfig, entry)
      : bridgeInRowDisplay(bridgeConfig, entry, now);
  const { inLabel, outLabel, outAmount, providerLabel, network, status } = display;
  // A trip of a loan says what it is for and what it moved, not the route under it.
  const borrowTitleKey = borrowEntryTitleKey(entry);
  const bridgeAmount = outAmount === undefined ? undefined : `${outAmount} ${outLabel}`;
  const amountText = borrowTitleKey ? borrowRowAmount(entry, display)?.value : bridgeAmount;
  const bridgeTitle =
    entry.bridgeProvider === 'usdcx' ? t('usdcxBurnTitle') : t('bridgeRowTitle', { from: inLabel, to: outLabel });

  return (
    <div
      className={classNames(
        'w-full flex items-center gap-3 py-4 cursor-pointer transition-colors duration-200 hover:bg-fill-pressed',
        !lastEntry && 'border-b',
        fullHistory && !lastEntry ? 'border-b-[#00000033] border-b-[0.27px]' : ''
      )}
    >
      <div
        className="flex items-center justify-center shrink-0 rounded-[10px] bg-transparent"
        style={{ width: 40, height: 40 }}
      >
        <TransactionIcon entry={entry} size="sm" />
      </div>

      <div className="flex flex-col grow min-w-0">
        <span className="text-ink font-medium truncate text-sm leading-none">
          {borrowTitleKey ? t(borrowTitleKey) : bridgeTitle}
        </span>
        {!borrowTitleKey && (
          <span className="text-xs text-muted truncate mt-1">
            {t('bridgeRowVia', { provider: providerLabel, network })}
          </span>
        )}
      </div>

      <div className="flex shrink-0 max-w-1/2 flex-col items-end gap-1">
        {amountText !== undefined && (
          <span className="max-w-full truncate text-sm font-medium leading-tight text-ink">{amountText}</span>
        )}
        <StatusBadge
          status={epochReturn.status ?? (hasOwnBridgeBadge(entry) ? bridgeBadgeStatusOf(entry, now) : status)}
        />
      </div>
    </div>
  );
};

/**
 * Smart Withdraw row: "Withdraw from Earn" / "Via Epoch → Miden" with a positive
 * incoming amount and a phase-driven `StatusBadge` (Redeeming → Delivering → Received,
 * or Failed), the same badge the bridge row draws.
 */
const EarnWithdrawRowContent: FC<Pick<HistoryItemProps, 'entry' | 'fullHistory' | 'lastEntry'>> = ({
  entry,
  fullHistory,
  lastEntry
}) => {
  const { t } = useTranslation();
  const phase = entry.earnWithdrawPhase ?? 'redeeming';
  const showAmount = phase !== 'failed' && entry.amount !== undefined;

  return (
    <div
      className={classNames(
        'w-full flex items-center gap-3 py-4 cursor-pointer transition-colors duration-200 hover:bg-fill-pressed',
        !lastEntry && 'border-b',
        fullHistory && !lastEntry ? 'border-b-border-card border-b-[0.27px]' : ''
      )}
    >
      <div
        className="flex items-center justify-center shrink-0 rounded-[10px] bg-transparent"
        style={{ width: 40, height: 40 }}
      >
        <TransactionIcon entry={entry} size="sm" />
      </div>

      <div className="flex flex-col grow min-w-0">
        <span className="text-ink font-medium truncate text-sm leading-none">{t('earnWithdrawRowTitle')}</span>
        <span className="text-xs text-muted truncate mt-1">{t('earnWithdrawRowVia')}</span>
      </div>

      <div className="flex shrink-0 max-w-1/2 flex-col items-end gap-1">
        {/* eslint-disable i18next/no-literal-string -- numeric amount sign prefix, not translatable copy */}
        {showAmount && (
          <TokenAmount
            amount={entry.amount?.toString()}
            symbol={entry.token}
            prefix="+"
            rounding="down"
            className="max-w-full truncate text-sm font-medium leading-tight text-positive-tint-ink"
          />
        )}
        {/* eslint-enable i18next/no-literal-string */}
        <StatusBadge status={phase} />
      </div>
    </div>
  );
};

const HistoryItem = memo<HistoryItemProps>(({ className, fullHistory, entry, lastEntry }) => {
  return (
    <div className={classNames('w-full text-ink', className)}>
      {entry.explorerLink ? (
        <a draggable={false} href={entry.explorerLink} target="_blank" rel="noreferrer">
          <HistoryContent fullHistory={fullHistory} entry={entry} lastEntry={lastEntry} />
        </a>
      ) : (
        <Link to={`/history-details/${entry.txId}`}>
          <HistoryContent fullHistory={fullHistory} entry={entry} lastEntry={lastEntry} />
        </Link>
      )}
    </div>
  );
});

export default HistoryItem;
