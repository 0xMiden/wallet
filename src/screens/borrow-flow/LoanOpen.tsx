import React, { FC, ReactNode, useEffect, useState } from 'react';

import { AnimatePresence, motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button } from 'components/Button';
import { FlowLayout } from 'components/flow/FlowLayout';
import { FlowSpinner } from 'components/flow/FlowSpinner';
import { DetailCard, DetailDisclosure, DetailRow } from 'components/ui/DetailCard';
import { ListRow } from 'components/ui/ListRow';
import { MetricCard } from 'components/ui/MetricCard';
import { Notice } from 'components/ui/Notice';
import { TextAction } from 'components/ui/TextAction';
import { TokenAmount } from 'components/ui/TokenAmount';
import { usePreset } from 'lib/animation';
import { ethValueUsd, interestFor, type LoanActionKind, partOfOneSaleBps } from 'lib/borrow/math';
import { BORROW_USDC_DECIMALS, type BorrowOperation, BPS } from 'lib/borrow/types';
import { navigate } from 'lib/woozie';
import { depositNetworkName } from 'screens/deposit-flow/pending-deposit-route';

import { BringBack, returnable } from './BringBack';
import { ethText, percentText, priceText, rateText, usdcText, usdText } from './format';
import { type LoanFacts, unitsOf } from './loan-facts';
import { isUnlocking, useUnlockCountdown } from './operation-steps';
import { NOTICE_ACTION, RoomBar, StaleNotice } from './parts';
import { borrowActionPath, loanActionKindOf } from './paths';
import { RescueActions } from './RescueActions';
import { fromMiden, SMALL_UNITS, SMALL_WEI, useLoanActions } from './useLoanActions';
import { useLoanCommand } from './useLoanCommand';

const DAY_MS = 86_400_000;

const pendingText = (kind: BorrowOperation['kind']): string => {
  switch (kind) {
    case 'open':
    case 'more':
      return 'borrowPendingMore';
    case 'take':
    case 'return':
      return 'borrowPendingTake';
    case 'sell':
      return 'borrowPendingSell';
    case 'repay':
      return 'borrowPendingRepay';
    case 'add':
      return 'borrowPendingAdd';
  }
};

const doneText = (kind: BorrowOperation['kind']): string => {
  switch (kind) {
    case 'open':
    case 'more':
      return 'borrowDoneMore';
    case 'take':
    case 'return':
      return 'borrowDoneTake';
    case 'sell':
      return 'borrowDoneSell';
    case 'repay':
      return 'borrowDoneRepay';
    case 'add':
      return 'borrowDoneAdd';
  }
};

const executeText = (kind: BorrowOperation['kind']): string => {
  switch (kind) {
    case 'repay':
    case 'add':
      return 'borrowPendingArrive';
    default:
      return 'borrowPendingFast';
  }
};

const stepText = ({ step, kind }: BorrowOperation): string => {
  switch (step) {
    case 'send':
    case 'arrive':
      return 'borrowPendingTravel';
    case 'execute':
      return executeText(kind);
    case 'unlock':
      return 'borrowUnlockBody';
    case 'return':
    case 'deliver':
      return 'borrowPendingBack';
  }
};

/** The change that is on its way, or the one that finished while the page was open. */
const Moving: FC<{ facts: LoanFacts }> = ({ facts }) => {
  const { t } = useTranslation();
  const reveal = usePreset('reveal');
  const { running, loan, lockedWei } = facts;
  const { operation } = loan;
  const [watched, setWatched] = useState<string>();
  const countdown = useUnlockCountdown(running);
  useEffect(() => {
    if (running) setWatched(running.id);
  }, [running]);
  const done = operation?.status === 'done' && operation.id === watched ? operation : undefined;
  const shown = running ?? done;

  const amountOf = (moving: BorrowOperation): string => {
    if (isUnlocking(moving) && lockedWei > 0n) return ethText(lockedWei, 'down');
    switch (moving.kind) {
      case 'open':
      case 'more':
      case 'repay':
        return usdcText(unitsOf(moving.usdcUnits));
      default:
        return ethText(unitsOf(moving.ethWei));
    }
  };

  return (
    <AnimatePresence initial={false} mode="wait">
      {shown && (
        <motion.div
          key={running ? 'pending' : 'done'}
          role="status"
          data-testid={running ? 'borrow-moving' : 'borrow-moved'}
          className="mb-3 flex items-center gap-3 rounded-2xl bg-accent-borrow-tint px-4 py-3"
          initial={reveal.initial}
          animate={reveal.animate}
          exit={reveal.exit}
          transition={reveal.transition}
        >
          {running ? (
            <>
              <FlowSpinner accent="borrow" size={24} thickness={0.13} />
              <span className="min-w-0 flex-1">
                <span className="block text-row-title text-ink">
                  {t(pendingText(isUnlocking(running) ? 'take' : running.kind), { amount: amountOf(running) })}
                </span>
                <span className="block text-caption text-muted">
                  {t(stepText(running), { chain: depositNetworkName(loan.chainId) })}
                </span>
              </span>
              {countdown && <span className="shrink-0 text-value text-ink tabular-nums">{countdown}</span>}
            </>
          ) : (
            <>
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-accent-borrow text-accent-borrow-on">
                <Icon name={IconName.Checkmark} size="xs" fill="currentColor" />
              </span>
              <span className="text-row-title text-ink">{t(doneText(shown.kind))}</span>
            </>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
};

const stoppedText = ({ refusal }: BorrowOperation): string => {
  switch (refusal) {
    case 'fee-too-high':
      return 'borrowStoppedFee';
    case 'pool-closed':
      return 'borrowStoppedPool';
    case 'sale-too-large':
      return 'borrowStoppedSale';
    default:
      return 'borrowStopped';
  }
};

/** The last change did not happen. The money is safe, so the user can try it again, with its new fee on that page. */
const Stopped: FC<{ facts: LoanFacts }> = ({ facts }) => {
  const { t } = useTranslation();
  const { operation, id } = facts.loan;
  const kind = loanActionKindOf(operation?.kind);
  switch (operation?.status) {
    case 'refused':
    case 'failed':
      return (
        <Notice tone="warning" className="mb-3" data-testid="borrow-stopped">
          {t(stoppedText(operation))}
          {kind && (
            <div>
              <TextAction
                onClick={() => navigate(borrowActionPath(id, kind))}
                className={NOTICE_ACTION}
                data-testid="borrow-stopped-again"
              >
                {t('tryAgain')}
              </TextAction>
            </div>
          )}
        </Notice>
      );
    default:
      return null;
  }
};

/** Money at the loan address that no operation uses. */
const Idle: FC<{ facts: LoanFacts }> = ({ facts }) => {
  const { t } = useTranslation();
  const { wei, usdcUnits } = returnable(facts);
  const amounts = [
    ...(wei >= SMALL_WEI ? [ethText(wei, 'down')] : []),
    ...(usdcUnits >= SMALL_UNITS ? [usdcText(usdcUnits, 'down')] : [])
  ];
  if (facts.running || amounts.length === 0) return null;
  return (
    <section className="mb-4 flex flex-col gap-3 rounded-2xl bg-fill p-4" data-testid="borrow-idle">
      <p className="text-body-sm text-ink">{t('borrowIdle', { amount: amounts.join(' + ') })}</p>
      <BringBack facts={facts} secondary data-testid="borrow-bring-back" />
    </section>
  );
};

const SaleCard: FC<{ facts: LoanFacts }> = ({ facts }) => {
  const { t } = useTranslation();
  const { loan, position, state } = facts;
  const { markSeen, busy } = useLoanCommand(loan.id);
  const { sale } = loan;
  if (!sale || sale.seen) return null;
  const paid = unitsOf(sale.paidUnits);
  const rows = [
    { label: t('borrowSaleSold'), value: ethText(unitsOf(sale.ethWei), 'up') },
    { label: t('borrowSalePaid'), value: usdcText(paid, 'down') },
    ...(state
      ? [
          {
            label: t('borrowSalePenalty'),
            value: t('borrowSalePenaltyValue', {
              amount: usdcText((paid * state.liquidationPenaltyBps) / BPS, 'up'),
              percent: percentText(state.liquidationPenaltyBps)
            })
          }
        ]
      : []),
    ...(position ? [{ label: t('borrowSaleKept'), value: ethText(position.collateralWei, 'down') }] : [])
  ];
  return (
    <section className="mb-4 rounded-2xl bg-negative-tint px-4 pb-2 pt-4" data-testid="borrow-sale">
      <h2 className="font-heading text-title-section text-negative-tint-ink">{t('borrowSaleTitle')}</h2>
      <dl className="mt-2 text-body-sm text-ink">
        {rows.map(({ label, value }) => (
          <div key={label} className="flex justify-between gap-3 border-t border-ink/10 py-2">
            <dt>{label}</dt>
            <dd className="text-right text-value tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <TextAction
        onClick={markSeen}
        disabled={busy}
        className="-ml-1 text-negative-tint-ink"
        data-testid="borrow-sale-ok"
      >
        {t('iUnderstand')}
      </TextAction>
    </section>
  );
};

const Group: FC<{ title: string; tag: string; children: ReactNode }> = ({ title, tag, children }) => (
  <section className="mt-5">
    <div className="flex items-baseline justify-between gap-3">
      <h2 className="font-heading text-title-section text-ink">{title}</h2>
      <span className="text-caption text-muted">{tag}</span>
    </div>
    <div className="-mx-4">{children}</div>
  </section>
);

export const LoanOpen: FC<{ facts: LoanFacts; onLeave: () => void }> = ({ facts, onLeave }) => {
  const { t } = useTranslation();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { loan, position, state, free, risk, blocked, stale, unread } = facts;
  const actions = useLoanActions(facts);
  const { most, none, feeMissing } = actions;
  const debt = position?.debtUnits ?? 0n;
  const chain = depositNetworkName(loan.chainId);
  const danger = !free && risk !== undefined && risk.level !== 'calm';

  const subOf = (kind: LoanActionKind): string => {
    switch (true) {
      case blocked:
        return t('borrowActWait');
      case !state || !position:
        return t('borrowActNoPrice');
      case fromMiden(kind) && feeMissing:
        return t('insufficientFeeAssetShort');
      case none(kind):
        return t(fromMiden(kind) ? 'borrowActNone' : 'borrowActNoRoom');
      case kind === 'more':
        return t('borrowAmountUpTo', { amount: usdcText(most(kind), 'down') });
      case kind === 'take':
        return t('borrowAmountUpTo', { amount: ethText(most(kind), 'down') });
      case kind === 'sell':
        return t('borrowActSellSub');
      case kind === 'repay':
        return t('borrowActRepaySub');
      default:
        return t('borrowActAddSub');
    }
  };
  const open = (kind: LoanActionKind) => () => navigate(borrowActionPath(loan.id, kind));
  const row = (kind: LoanActionKind, title: string, icon: IconName) => (
    <ListRow
      icon={<Icon name={icon} size="sm" fill="currentColor" />}
      title={title}
      subtitle={subOf(kind)}
      chevron
      accent="borrow"
      disabled={actions.off(kind)}
      onClick={open(kind)}
      data-testid={`borrow-act-${kind}`}
    />
  );

  const footer = () => {
    switch (true) {
      case free:
        return (
          <Button
            accent="borrow"
            title={t('borrowActTake')}
            disabled={actions.off('take')}
            onClick={open('take')}
            className="w-full max-w-none"
            data-testid="borrow-take-all"
          />
        );
      case danger:
        return <RescueActions loanId={loan.id} actions={actions} />;
      default:
        return (
          <Button
            accent="borrow"
            title={t('borrowActRepayShort')}
            disabled={actions.off('repay')}
            onClick={open('repay')}
            className="w-full max-w-none"
            data-testid="borrow-repay"
          />
        );
    }
  };

  const rows = {
    more: row('more', t('borrowActMore'), IconName.Add),
    take: row('take', t('borrowActTake'), IconName.ArrowUp),
    sell: row('sell', t('borrowActSell'), IconName.Convert),
    repay: row('repay', t('borrowActRepay'), IconName.Coins),
    add: row('add', t('borrowActAdd'), IconName.ArrowDown)
  };
  const fast = (
    <Group key="fast" title={t('borrowGroupFast')} tag={t('borrowGroupFastSub')}>
      {!free && rows.more}
      {rows.take}
      {!free && rows.sell}
    </Group>
  );
  const slow = !free && (
    <Group key="slow" title={t('borrowGroupSlow')} tag={t('borrowGroupSlowSub')}>
      {rows.repay}
      {rows.add}
    </Group>
  );
  const locked = position && ethText(position.collateralWei, 'down');

  const interest = debt + unitsOf(loan.repaidUnits) - unitsOf(loan.borrowedUnits);
  const days = Math.floor((Date.now() - (loan.openedAt ?? loan.createdAt)) / DAY_MS);
  const grows = () => {
    switch (true) {
      case free:
        return t('borrowLoanNoDebtBody');
      case state !== undefined:
        return t('borrowLoanGrows', { amount: usdcText(state ? interestFor(debt, state, 1) : 0n, 'up') });
      default:
        return null;
    }
  };

  return (
    <FlowLayout title={t('borrowLoanTitle')} onBack={onLeave} footer={footer()}>
      <SaleCard facts={facts} />
      <Moving facts={facts} />
      <Stopped facts={facts} />
      <Idle facts={facts} />

      <div className="text-body-sm text-muted">{t(free ? 'borrowLoanNoDebt' : 'borrowLoanOwe')}</div>
      <TokenAmount
        {...(position ? { amount: debt, decimals: BORROW_USDC_DECIMALS } : { amount: undefined })}
        rounding="up"
        grouping
        animated
        minimumFractionDigits={2}
        trimTrailingZeros={false}
        symbol="USDC"
        className="block truncate font-heading text-hero-value text-ink tabular-nums"
        data-testid="borrow-debt"
      />
      <div className="text-caption text-muted">{grows()}</div>
      {stale && state && <StaleNotice className="mt-2" />}

      {!free && !state && !unread && (
        <Notice tone="warning" title={t('borrowPriceUnknownTitle')} className="mt-4" data-testid="borrow-no-price">
          {t('borrowPriceUnknownBody')}
        </Notice>
      )}
      {!free && state && position && risk && (
        <>
          <RoomBar className="mt-4" level={risk.level} roomBps={risk.roomBps} />
          <div className="mt-3 grid grid-cols-2 gap-3">
            <MetricCard label={t('borrowEthNow')} value={usdText(state.ethPrice)} />
            <MetricCard label={t('borrowSellsBelow')} value={priceText(risk.salePrice)} />
          </div>
          {risk.level === 'act' && (
            <Notice errorId={null} tone="negative" className="mt-3" data-testid="borrow-danger">
              {t(partOfOneSaleBps(position, state) === BPS ? 'borrowRoomActWhole' : 'borrowRoomActPart', {
                percent: percentText(state.liquidationPenaltyBps)
              })}
            </Notice>
          )}
        </>
      )}

      {/* With little room, the actions that make the loan safer come first. */}
      {danger ? [slow, fast] : [fast, slow]}

      <DetailCard className="mb-2 mt-5">
        <DetailDisclosure
          title={t('details')}
          summary={position && t('borrowLoanLocked', { eth: ethText(position.collateralWei, 'down') })}
          open={detailsOpen}
          onOpenChange={setDetailsOpen}
          data-testid="borrow-details"
        >
          {position && (
            <DetailRow
              label={t('borrowDetailLocked')}
              sub={state && usdText(ethValueUsd(position.collateralWei, state), 'down')}
            >
              {locked}
            </DetailRow>
          )}
          {state && (
            <DetailRow label={t('borrowReviewInterest')}>
              {t('borrowReviewInterestValue', { rate: rateText(state.borrowRate) })}
            </DetailRow>
          )}
          {!loan.recovered && interest > 0n && (
            <DetailRow label={t('borrowDetailInterest')}>{usdcText(interest, 'up')}</DetailRow>
          )}
          <DetailRow label={t('borrowClosedOpen')}>{days > 0 ? days : t('borrowClosedToday')}</DetailRow>
          <DetailRow label={t('borrowDetailAddress', { chain })} stacked>
            {loan.address}
          </DetailRow>
        </DetailDisclosure>
      </DetailCard>
    </FlowLayout>
  );
};
