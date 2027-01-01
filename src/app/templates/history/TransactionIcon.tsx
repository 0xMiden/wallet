import React, { FC } from 'react';

import { ReactComponent as FaucetIcon } from 'app/icons/faucet-new.svg';
import { ReactComponent as PendingIcon } from 'app/icons/rotate.svg';
import { Icon, IconName } from 'app/icons/v2';
import { ReactComponent as FailedCrossIcon } from 'app/icons/v2/failed-cross.svg';
import { ReactComponent as ReceiveIcon } from 'app/icons/v2/receive-new.svg';
import { ReactComponent as SendIcon } from 'app/icons/v2/send-new.svg';
import { ReactComponent as SwapIcon } from 'app/icons/v2/swap.svg';
import { STRUCTURAL_GUARDIAN_TYPES } from 'lib/miden/db/types';

import { HistoryEntryType, IHistoryEntry } from './IHistoryEntry';
import { bridgeStatusOf, earnDepositSettlementOf, isFaucetRequest, TRANSACTION_COLORS } from './transactionUtils';

/**
 * Slate square behind the white swap glyph for bridge rows, and the accent for a Guardian op.
 * The `--tx-bridge` token the activity list paints on those rows (`bg-tx-bridge`, HistoryView),
 * so a row's icon and its detail page's section rule are one colour.
 *
 * Read from `TRANSACTION_COLORS` rather than spelled out again: the bridge progress and receipt
 * screens tint their summary arrow with it, and they cannot import this module without pulling
 * in every glyph it draws.
 */
const SLATE_ICON_BG = TRANSACTION_COLORS.bridge;

/**
 * A structural Guardian operation: a guardian switch, a device-key rotation or a procedure-threshold
 * update. None moves value; each draws the Guardian glyph on the slate in Activity and the slate
 * accent on its detail page.
 */
export const isGuardianOp = (txType: IHistoryEntry['txType']): boolean => STRUCTURAL_GUARDIAN_TYPES.includes(txType);

/** A transaction a connected app asked for. Its persisted icon is DEFAULT too, though nothing says money arrived. */
export const isAppTransaction = (entry: IHistoryEntry): boolean =>
  entry.txType === 'execute' && (entry.transactionIcon ?? 'DEFAULT') === 'DEFAULT';

/**
 * An earn row renders as failed (red cross + red accent) when the tx hard-failed, a
 * withdraw phase failed, or a deposit's lending leg settled `failed`. Routing the
 * deposit case through `earnDepositSettlementOf` keeps the glyph/accent in lockstep
 * with the red "Failed" status chip the activity list and details page already render
 * for that same state.
 */
const isEarnRowFailed = (entry: IHistoryEntry): boolean =>
  entry.transactionIcon === 'FAILED' ||
  entry.earnWithdrawPhase === 'failed' ||
  (entry.txType === 'earn-deposit' && earnDepositSettlementOf(entry) === 'failed');

type TransactionIconSize = 'sm' | 'lg';

interface TransactionIconProps {
  entry: IHistoryEntry;
  size?: TransactionIconSize;
}

const sizeConfig = {
  sm: { container: 'w-8.5 h-8.5', icon: 'w-4.5 h-4.5', sendIcon: 'w-3.5 h-3.5', pending: 'w-6 h-6' },
  lg: { container: 'w-18 h-18', icon: 'w-8 h-8', sendIcon: 'w-8 h-8', pending: 'w-8 h-8' }
};

const whiteIconClass = 'text-pure-white [&_path]:fill-pure-white';

/** Shared accent used by both the transaction glyph and detail-section dividers. */
export const getTransactionIconBackgroundColor = (entry: IHistoryEntry): string => {
  // Checked first (#1250): a row the wallet cannot rule out as landed is not the grey
  // cancelled or red failed look, whatever the row's txType.
  if (entry.isUnconfirmed) return 'var(--status-pending)';
  if (entry.isCancelled) return 'var(--tx-other)';
  if (entry.transactionIcon === 'FAILED') return 'var(--status-negative)';

  if (entry.txType === 'bridged-send' || entry.bridgeInProvider) {
    switch (bridgeStatusOf(entry)) {
      case 'failed':
        return 'var(--status-negative)';
      // An expired deposit got no funds, so nothing failed: the grey of a cancelled row.
      case 'expired':
        return 'var(--tx-other)';
      default:
        return entry.borrow ? TRANSACTION_COLORS.borrow : SLATE_ICON_BG;
    }
  }

  // A Guardian op's persisted icon is DEFAULT, which the switch below would paint
  // the green of money arriving, on a page where nothing moved. It takes the slate
  // its activity row is painted with.
  // So does a transaction an app asked for.
  if (isGuardianOp(entry.txType) || isAppTransaction(entry)) return SLATE_ICON_BG;

  // Earn rows keep the Earn accent across states; any failed earn leg goes red.
  if (entry.txType === 'earn-deposit' || entry.txType === 'earn-withdraw') {
    return isEarnRowFailed(entry) ? 'var(--status-negative)' : 'var(--tx-earn)';
  }

  if (isFaucetRequest(entry)) return TRANSACTION_COLORS.faucet;

  // A name registration uses the brand colour, as its flow does (`accentForTransactionType`).
  if (entry.txType === 'register-name') return 'var(--accent-primary)';

  switch (entry.transactionIcon) {
    case 'SEND':
      return TRANSACTION_COLORS.send;
    case 'SWAP':
      return 'var(--tx-swap)';
    case 'RECEIVE':
    default:
      return TRANSACTION_COLORS.receive;
  }
};

const TransactionIcon: FC<TransactionIconProps> = ({ entry, size = 'sm' }) => {
  const config = sizeConfig[size];
  const isPending =
    entry.type === HistoryEntryType.PendingTransaction || entry.type === HistoryEntryType.ProcessingTransaction;

  // Checked first (#1250), before cancelled, failed, bridge and earn: the pending tone,
  // not the grey cancelled or red failed look, whatever the row's txType.
  if (entry.isUnconfirmed) {
    return (
      <div className={`${config.container} rounded-full flex items-center justify-center bg-status-pending`}>
        <PendingIcon className={`${config.sendIcon} ${whiteIconClass}`} />
      </div>
    );
  }

  if (entry.isCancelled) {
    return (
      <div className={`${config.container} rounded-full flex items-center justify-center bg-tx-other`}>
        <FailedCrossIcon className={config.sendIcon} />
      </div>
    );
  }

  if (entry.txType === 'bridged-send' || entry.txType === 'bridged-receive' || entry.bridgeInProvider) {
    const bridgeStatus = bridgeStatusOf(entry);
    if (bridgeStatus === 'failed' || bridgeStatus === 'expired') {
      // An expired deposit got no funds, so nothing failed: the grey of a cancelled row, not the red of a failure.
      const background = bridgeStatus === 'expired' ? 'bg-tx-other' : 'bg-status-negative';
      return (
        <div className={`${config.container} rounded-full flex items-center justify-center ${background}`}>
          <Icon
            name={IconName.Close}
            size={size === 'lg' ? 'lg' : 'sm'}
            className="text-pure-white"
            fill="currentColor"
          />
        </div>
      );
    }

    if (entry.borrow) {
      return (
        <div className={`${config.container} rounded-full flex items-center justify-center bg-tx-borrow`}>
          <Icon
            name={IconName.Earn}
            size={size === 'lg' ? 'lg' : 'sm'}
            className="[&_path]:fill-pure-white [&_path]:stroke-pure-white"
          />
        </div>
      );
    }

    return (
      <div
        className={`${config.container} rounded-full flex items-center justify-center`}
        style={{ backgroundColor: SLATE_ICON_BG }}
      >
        <SwapIcon className={config.icon} />
      </div>
    );
  }

  // Earn transactions keep the Earn glyph across states even when their underlying
  // transaction icon is RECEIVE/SEND. A hard Miden-side failure, a failed withdraw
  // phase, or a failed deposit lending leg retains the failed cross, so the summary/
  // hero glyph agrees with the full Activity list, the divider accent, and the chip.
  if (entry.txType === 'earn-deposit' || entry.txType === 'earn-withdraw') {
    if (isEarnRowFailed(entry)) {
      return (
        <div className={`${config.container} rounded-full flex items-center justify-center bg-status-negative`}>
          <FailedCrossIcon className={config.sendIcon} />
        </div>
      );
    }
    return (
      <div className={`${config.container} rounded-full flex items-center justify-center bg-tx-earn`}>
        <Icon
          name={IconName.Earn}
          size={size === 'lg' ? 'lg' : 'sm'}
          className="[&_path]:fill-pure-white [&_path]:stroke-pure-white"
        />
      </div>
    );
  }

  if (isPending) {
    return <PendingIcon className={`${config.pending} animate-spin ${whiteIconClass}`} />;
  }

  // Mirrors the Activity row (HistoryView): without this a Guardian op's DEFAULT icon
  // falls through to the receive arrow.
  if (isGuardianOp(entry.txType)) {
    if (entry.transactionIcon === 'FAILED') {
      return (
        <div className={`${config.container} rounded-full flex items-center justify-center bg-status-negative`}>
          <FailedCrossIcon className={config.sendIcon} />
        </div>
      );
    }
    return (
      <div
        className={`${config.container} rounded-full flex items-center justify-center`}
        style={{ backgroundColor: SLATE_ICON_BG }}
      >
        <Icon name={IconName.Key} size={size === 'lg' ? 'lg' : 'sm'} fill="currentColor" className="text-pure-white" />
      </div>
    );
  }

  if (isAppTransaction(entry)) {
    return (
      <div
        className={`${config.container} rounded-full flex items-center justify-center`}
        style={{ backgroundColor: SLATE_ICON_BG }}
      >
        <Icon name={IconName.Apps} size={size === 'lg' ? 'lg' : 'sm'} fill="currentColor" className="text-pure-white" />
      </div>
    );
  }

  if (isFaucetRequest(entry)) {
    return (
      <div
        className={`${config.container} flex items-center justify-center rounded-full`}
        style={{ backgroundColor: TRANSACTION_COLORS.faucet }}
      >
        <FaucetIcon className={`${config.icon} ${whiteIconClass}`} />
      </div>
    );
  }

  // A name registration shows a person glyph on the brand colour, not the send
  // glyph: the row pays for a name, it does not send funds to a person.
  if (entry.txType === 'register-name' && entry.transactionIcon !== 'FAILED') {
    return (
      <div className={`${config.container} flex items-center justify-center rounded-full bg-accent-primary`}>
        <Icon name={IconName.User} size={size === 'lg' ? 'lg' : 'sm'} className={whiteIconClass} />
      </div>
    );
  }

  switch (entry.transactionIcon) {
    case 'FAILED':
      return (
        <div className={`${config.container} rounded-full flex items-center justify-center bg-status-negative`}>
          <FailedCrossIcon className={config.sendIcon} />
        </div>
      );
    case 'SEND':
      return (
        <div
          className={`${config.container} flex items-center justify-center rounded-full`}
          style={{ backgroundColor: TRANSACTION_COLORS.send }}
        >
          <SendIcon className={`${config.sendIcon} ${whiteIconClass}`} />
        </div>
      );
    case 'SWAP':
      // Purple square + white swap arrows, matching the ActivityRow treatment.
      return (
        <div className={`${config.container} rounded-full flex items-center justify-center bg-tx-swap`}>
          <Icon name={IconName.Convert} size={size === 'lg' ? 'lg' : 'sm'} className="[&_path]:stroke-pure-white" />
        </div>
      );
    case 'RECEIVE':
    default:
      return (
        <div
          className={`${config.container} flex items-center justify-center rounded-full`}
          style={{ backgroundColor: TRANSACTION_COLORS.receive }}
        >
          <ReceiveIcon className={`${config.icon} ${whiteIconClass}`} />
        </div>
      );
  }
};

export default TransactionIcon;
