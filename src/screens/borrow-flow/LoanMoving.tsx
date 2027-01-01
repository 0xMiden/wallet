import React, { FC, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Button, ButtonVariant } from 'components/Button';
import { FlowLayout } from 'components/flow/FlowLayout';
import { TokenLogo } from 'components/TokenLogo';
import { DetailCard, DetailDisclosure, DetailRow } from 'components/ui/DetailCard';
import { Notice } from 'components/ui/Notice';
import { TokenAmount, UsdAmount } from 'components/ui/TokenAmount';
import {
  debtFor,
  ethValueUsd,
  loanToValueBps,
  maxNewLtvBps,
  newLoanPosition,
  roomToFallBps,
  salePrice
} from 'lib/borrow/math';
import {
  BORROW_ETH_DECIMALS,
  BORROW_PRICE_DECIMALS,
  BORROW_USDC_DECIMALS,
  type BorrowRefusal,
  BPS
} from 'lib/borrow/types';
import { HistoryAction, navigate } from 'lib/woozie';
import { depositNetworkName } from 'screens/deposit-flow/pending-deposit-route';
import { ReceiptRows, TransactionSuccessLayout } from 'screens/generating-transaction/success/TransactionSuccessLayout';

import { BringBack } from './BringBack';
import { ethText, percentText, priceText, rateText, usdcText } from './format';
import { ethOfLoan, type LoanFacts, unitsOf } from './loan-facts';
import { isUnlocking, operationSteps, useUnlockCountdown } from './operation-steps';
import { Route, StaleNotice, Steps } from './parts';
import { BORROW_NEW_PATH, EARN_PATH } from './paths';
import { feeText, networkMaximum } from './quote-facts';
import { QuoteNotice } from './QuoteNotice';
import { useBorrowFaucets } from './useBorrowFunds';
import { marketLends } from './useBorrowMarket';
import { useOpenQuote } from './useBorrowQuote';
import { useLoanCommand } from './useLoanCommand';

const DAY_MS = 86_400_000;
const USDC_UNIT = 1_000_000n;

interface PhaseProps {
  facts: LoanFacts;
  onLeave: () => void;
}

/** The one message of a page that waits: a title, a line, and what is on its way. */
const Message: FC<{ title: string; body: string; summary?: string }> = ({ title, body, summary }) => (
  <div className="mt-6 text-center">
    <h2 className="font-heading text-title-tab text-ink">{title}</h2>
    <p className="mt-1.5 text-body-sm text-muted">{body}</p>
    {summary && (
      <p
        className="mt-4 inline-flex rounded-full bg-accent-borrow-tint px-4 py-2 text-value text-accent-borrow-ink tabular-nums"
        data-testid="borrow-moving-amount"
      >
        {summary}
      </p>
    )}
  </div>
);

const Failed: FC = () => {
  const { t } = useTranslation();
  return (
    <Notice errorId="borrowTryAgain" tone="negative" role="alert" data-testid="borrow-command-failed">
      {t('borrowTryAgain')}
    </Notice>
  );
};

/** From the signature until the USDC is on Miden. Once Aave lent the USDC, the loan itself is one tap away. */
export const Opening: FC<PhaseProps & { onSeeLoan: () => void }> = ({ facts, onLeave, onSeeLoan }) => {
  const { t } = useTranslation();
  const { loan } = facts;
  const { operation } = loan;
  const faucets = useBorrowFaucets(loan.chainId);
  const chain = depositNetworkName(loan.chainId);
  const { keys, step } = operationSteps(operation);
  const summary =
    operation?.usdcUnits && operation.ethWei
      ? t('borrowOpeningSummary', {
          usdc: usdcText(unitsOf(operation.usdcUnits)),
          eth: ethText(unitsOf(operation.ethWei), 'up')
        })
      : undefined;
  return (
    <FlowLayout
      title={t('borrowOpeningTitle')}
      onClose={onLeave}
      footer={
        <div className="flex flex-col gap-2">
          <Button
            accent="borrow"
            title={t('borrowBackToEarn')}
            onClick={onLeave}
            className="w-full max-w-none"
            data-testid="borrow-done"
          />
          {loan.phase === 'open' && (
            <Button
              variant={ButtonVariant.Secondary}
              title={t('borrowViewLoan')}
              onClick={onSeeLoan}
              className="w-full max-w-none"
              data-testid="borrow-see-loan"
            />
          )}
          {operation?.late && operation.sendTxId && (
            <Button
              variant={ButtonVariant.Secondary}
              title={t('viewInActivities')}
              onClick={() => navigate(`/history-details/${operation.sendTxId}`)}
              className="w-full max-w-none"
              data-testid="borrow-late-activity"
            />
          )}
        </div>
      }
    >
      <Route chainId={loan.chainId} out={faucets.eth} back={faucets.usdc} step={step} />
      <Message
        title={t(operation?.late ? 'borrowOpeningLate' : 'borrowOpeningClose')}
        body={t(operation?.late ? 'borrowOpeningLateBody' : 'borrowOpeningCloseBody')}
        summary={summary}
      />
      <div className="mt-6 border-t border-hairline">
        <Steps step={step} labels={keys.map(key => t(key, { chain }))} />
      </div>
    </FlowLayout>
  );
};

export const Arrived: FC<PhaseProps & { onSeeLoan: () => void }> = ({ facts, onLeave, onSeeLoan }) => {
  const { t } = useTranslation();
  const { loan, position, risk } = facts;
  return (
    <TransactionSuccessLayout
      headerTitle=""
      accent="borrow"
      title={t('borrowArrivedTitle')}
      primaryAction={{ label: t('borrowViewLoan'), onClick: onSeeLoan, testId: 'borrow-see-loan' }}
      onClose={onLeave}
    >
      <ReceiptRows
        className="mt-6"
        rows={[
          { label: t('borrowLoanOwe'), value: usdcText(position?.debtUnits ?? unitsOf(loan.borrowedUnits), 'up') },
          ...(position ? [{ label: t('borrowDetailLocked'), value: ethText(position.collateralWei, 'down') }] : []),
          ...(risk ? [{ label: t('borrowSellsBelow'), value: priceText(risk.salePrice) }] : [])
        ]}
      />
    </TransactionSuccessLayout>
  );
};

const WAITING_AMOUNT = 'block truncate font-heading text-title-page text-ink';

/** The money that waits for the user, in the one box of a page that gives it back. */
const Waiting: FC<{ facts: LoanFacts; label: string }> = ({ facts, label }) => {
  const faucets = useBorrowFaucets(facts.loan.chainId);
  const wei = ethOfLoan(facts);
  const usdc = facts.position?.idleUsdcUnits ?? 0n;
  if (wei <= 0n && usdc <= 0n) return null;
  return (
    <div className="mt-4 rounded-2xl bg-fill p-4" data-testid="borrow-waiting">
      <div className="text-caption text-muted">{label}</div>
      {wei > 0n && (
        <div className="mt-2 flex items-center gap-4">
          <TokenLogo faucetId={faucets.eth} size="lg" />
          <div className="min-w-0">
            <TokenAmount
              amount={wei}
              decimals={BORROW_ETH_DECIMALS}
              rounding="down"
              minimumFractionDigits={4}
              symbol="ETH"
              className={WAITING_AMOUNT}
            />
            {facts.state && (
              <UsdAmount
                amount={ethValueUsd(wei, facts.state)}
                decimals={BORROW_PRICE_DECIMALS}
                rounding="down"
                className="text-caption text-muted"
              />
            )}
          </div>
        </div>
      )}
      {usdc > 0n && (
        <div className="mt-2 flex items-center gap-4" data-testid="borrow-waiting-usdc">
          <TokenLogo faucetId={faucets.usdc} size="lg" />
          <TokenAmount
            amount={usdc}
            decimals={BORROW_USDC_DECIMALS}
            rounding="down"
            grouping
            minimumFractionDigits={2}
            symbol="USDC"
            className={WAITING_AMOUNT}
          />
        </div>
      )}
    </div>
  );
};

const refusedText = (refusal: BorrowRefusal | undefined, late: boolean): string => {
  // ETH that came too late has no refusal.
  if (late && refusal === undefined) return 'borrowRefusedLate';
  switch (refusal) {
    case 'price-fell':
      return 'borrowRefusedPrice';
    case 'pool-closed':
      return 'borrowRefusedPool';
    case 'too-little-arrived':
      return 'borrowRefusedLittle';
    case 'fee-too-high':
      return 'borrowRefusedFee';
    // Only a sale of an open loan stops for it.
    case 'sale-too-large':
    case undefined:
      return 'borrowRefusedOther';
  }
};

/** The ETH arrived and no loan opened. The user borrows what fits now, or takes the ETH back. */
export const Refused: FC<PhaseProps> = ({ facts, onLeave }) => {
  const { t } = useTranslation();
  const { loan, state, stale } = facts;
  const { retry, busy, failed } = useLoanCommand(loan.id);
  const { operation } = loan;
  const costly = operation?.refusal === 'fee-too-high';
  const wei = ethOfLoan(facts);
  // Whole dollars, never more than the user asked for and never more than the pool has.
  const asked = unitsOf(operation?.usdcUnits);
  const limits = state ? [debtFor(wei, state, maxNewLtvBps(state)), state.availableUsdc, asked] : [0n];
  const least = limits.reduce((low, next) => (next < low ? next : low));
  const fits = least - (least % USDC_UNIT);
  const lendState = state !== undefined && marketLends(state) && fits > 0n ? state : undefined;
  const next = newLoanPosition(wei, fits);
  // The fee stopped this loan, so the user sees the fee of now before the user tries again.
  const { quote, problem, refresh } = useOpenQuote(
    costly && lendState ? { state: lendState, usdcUnits: fits, ltvBps: loanToValueBps(next, lendState) } : undefined,
    loan
  );
  const retryState = problem?.code === 'fee-too-high' ? undefined : lendState;
  const fee = quote ? t('borrowAmountUpTo', { amount: feeText(networkMaximum(quote)) }) : '—';
  return (
    <FlowLayout
      title={t('borrowRefusedTitle')}
      onClose={onLeave}
      footer={
        <div className="flex flex-col gap-2">
          {failed && <Failed />}
          {retryState && (
            <Button
              accent="borrow"
              title={t('borrowRefusedRetry', { amount: usdcText(fits, 'down') })}
              disabled={busy || (costly && quote === undefined)}
              onClick={() => retry(fits)}
              className="w-full max-w-none"
              data-testid="borrow-retry"
            />
          )}
          <BringBack
            facts={facts}
            secondary={retryState !== undefined}
            disabled={busy}
            data-testid="borrow-bring-back"
          />
        </div>
      }
    >
      <p className="mt-2 text-body-sm text-ink">{t(refusedText(operation?.refusal, operation?.late === true))}</p>
      <Waiting facts={facts} label={t('borrowRefusedWaits')} />
      {stale && <StaleNotice className="mt-3" />}
      {problem && (
        <QuoteNotice
          problem={problem}
          chainId={loan.chainId}
          onRetry={() => refresh().catch(console.error)}
          className="mt-3"
        />
      )}
      {retryState && (
        <DetailCard className="mt-6" data-testid="borrow-retry-facts">
          <DetailRow label={t('borrowReviewInterest')}>
            {t('borrowReviewInterestValue', { rate: rateText(retryState.borrowRate) })}
          </DetailRow>
          <DetailRow label={t('borrowSellsBelow')}>
            {t('borrowReviewSaleValue', {
              price: priceText(salePrice(next, retryState)),
              percent: percentText(roomToFallBps(next, retryState))
            })}
          </DetailRow>
          {costly && (
            <DetailRow label={t('networkFee')} data-testid="borrow-retry-fee">
              {fee}
            </DetailRow>
          )}
        </DetailCard>
      )}
    </FlowLayout>
  );
};

/** A sale or the user paid the whole debt. The page leads with what remains and with the way to get it back. */
export const Ended: FC<PhaseProps> = ({ facts, onLeave }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { loan, position, state, stale } = facts;
  const { markSeen, busy } = useLoanCommand(loan.id);
  const { sale } = loan;
  const wei = ethOfLoan(facts);
  const usdcUnits = position?.idleUsdcUnits ?? 0n;
  const waits = wei > 0n || usdcUnits > 0n;
  // The ETH came back, and the USDC stayed because its trip cost more than the fee that the user reviewed.
  const { operation } = loan;
  const usdcStayed = operation?.kind === 'take' && operation.status === 'done' && wei === 0n && usdcUnits >= USDC_UNIT;
  const paid = unitsOf(sale?.paidUnits);
  const paidText = usdcText(paid, 'down');
  const endedText = (): string => {
    switch (true) {
      case sale === undefined:
        return 'borrowEndedPaid';
      case wei > 0n:
        return 'borrowEndedBody';
      default:
        return 'borrowEndedNothing';
    }
  };
  const leave = () => {
    markSeen();
    onLeave();
  };
  return (
    <FlowLayout
      title={t('borrowEndedTitle')}
      onBack={onLeave}
      footer={
        waits ? (
          <BringBack facts={facts} data-testid="borrow-ended-back" />
        ) : (
          <Button
            accent="borrow"
            title={t('done')}
            disabled={busy}
            onClick={leave}
            className="w-full max-w-none"
            data-testid="borrow-ended-done"
          />
        )
      }
    >
      <p className="mt-1 text-body-sm text-ink">{t(endedText())}</p>
      {usdcStayed && (
        <p className="mt-1 text-body-sm text-muted" data-testid="borrow-return-later">
          {t('borrowReturnLater')}
        </p>
      )}
      <Waiting facts={facts} label={t('borrowEndedWaits', { chain: depositNetworkName(loan.chainId) })} />
      {stale && <StaleNotice className="mt-3" />}
      {sale && (
        <DetailCard className="mt-5" data-testid="borrow-ended">
          <DetailRow label={t('borrowEndedKeep')}>{t('borrowEndedKeepValue')}</DetailRow>
          <DetailRow label={t('borrowSaleSold')}>{ethText(unitsOf(sale.ethWei), 'up')}</DetailRow>
          <DetailDisclosure title={t('details')} open={open} onOpenChange={setOpen}>
            <DetailRow label={t('borrowSalePaid')}>{paidText}</DetailRow>
            {state && (
              <DetailRow label={t('borrowSalePenalty')}>
                {t('borrowSalePenaltyValue', {
                  amount: usdcText((paid * state.liquidationPenaltyBps) / BPS, 'up'),
                  percent: percentText(state.liquidationPenaltyBps)
                })}
              </DetailRow>
            )}
          </DetailDisclosure>
        </DetailCard>
      )}
    </FlowLayout>
  );
};

/** The money that comes back. After it left the loan address, only the operation still knows the amount. */
const onItsWay = (facts: LoanFacts): { wei: bigint; usdcUnits: bigint } => {
  const { loan, lockedWei, position } = facts;
  const { operation } = loan;
  const atLoan = isUnlocking(operation) && lockedWei > 0n ? lockedWei : ethOfLoan(facts);
  const idle = position?.idleUsdcUnits ?? 0n;
  const usdc = operation?.kind === 'return' ? unitsOf(operation.usdcUnits) : 0n;
  return { wei: atLoan > 0n ? atLoan : unitsOf(operation?.ethWei), usdcUnits: idle > usdc ? idle : usdc };
};

/** The ETH is on its way back. It can wait on the way (`unlock`): that is slow, and not an error. */
export const Closing: FC<PhaseProps> = ({ facts, onLeave }) => {
  const { t } = useTranslation();
  const { loan } = facts;
  const { operation } = loan;
  const faucets = useBorrowFaucets(loan.chainId);
  const countdown = useUnlockCountdown(operation);
  const { keys, step, oneWay } = operationSteps(operation);
  const unlocking = isUnlocking(operation);
  const { wei, usdcUnits } = onItsWay(facts);
  const amounts = [
    ...(wei > 0n ? [ethText(wei, 'down')] : []),
    ...(usdcUnits > 0n ? [usdcText(usdcUnits, 'down')] : [])
  ];
  const summary = amounts.length > 0 ? amounts.join(' + ') : undefined;
  // The trip back stopped. The money is at the loan address, so one tap starts it again.
  const stopped = operation?.status === 'failed' || operation?.status === 'refused';
  return (
    <FlowLayout
      title={t(oneWay ? 'borrowReturningTitle' : 'borrowClosingTitle')}
      onClose={onLeave}
      footer={
        stopped ? (
          <BringBack facts={facts} data-testid="borrow-bring-back" />
        ) : (
          <Button
            accent="borrow"
            title={t('borrowBackToEarn')}
            onClick={onLeave}
            className="w-full max-w-none"
            data-testid="borrow-done"
          />
        )
      }
    >
      {/* The list can have more steps than the picture, where a coin on its way back is place 2. */}
      <Route
        chainId={loan.chainId}
        out={faucets.usdc}
        back={wei === 0n && usdcUnits > 0n ? faucets.usdc : faucets.eth}
        step={oneWay ? 2 : Math.min(step, 2)}
        oneWay={oneWay}
      />
      {stopped ? (
        <Message title={t('borrowReturnStopped')} body={t('borrowReturnStoppedBody')} summary={summary} />
      ) : (
        <>
          <Message
            title={t(unlocking ? 'borrowHomeClosing' : 'borrowOpeningClose')}
            body={t(unlocking ? 'borrowUnlockBody' : 'borrowOpeningCloseBody')}
            summary={summary}
          />
          <div className="mt-6 border-t border-hairline">
            <Steps
              step={step}
              labels={keys.map(key => t(key, { chain: depositNetworkName(loan.chainId) }))}
              meta={countdown}
            />
          </div>
        </>
      )}
    </FlowLayout>
  );
};

export const Closed: FC<PhaseProps> = ({ facts }) => {
  const { t } = useTranslation();
  const { loan } = facts;
  const borrowed = unitsOf(loan.borrowedUnits);
  const interest = unitsOf(loan.repaidUnits) - borrowed;
  const days = Math.floor(((loan.closedAt ?? loan.updatedAt) - (loan.openedAt ?? loan.createdAt)) / DAY_MS);
  const leave = (path: string) => () => navigate(path, HistoryAction.Replace);
  // The first trip failed, so there was no loan and there is nothing to celebrate.
  if (loan.operation?.kind === 'open' && loan.operation.status === 'failed') {
    const { sendTxId, step } = loan.operation;
    // The ETH left Miden and did not arrive. The transaction has the action that takes it back.
    const lostOnTheWay = sendTxId !== undefined && step !== 'send';
    return (
      <FlowLayout
        title={t('borrowRefusedTitle')}
        onClose={leave(EARN_PATH)}
        footer={
          <div className="flex w-full flex-col gap-2">
            {lostOnTheWay && (
              <Button
                accent="borrow"
                title={t('viewInActivities')}
                onClick={() => navigate(`/history-details/${sendTxId}`)}
                className="w-full max-w-none"
                data-testid="borrow-not-opened-activity"
              />
            )}
            <Button
              accent="borrow"
              variant={lostOnTheWay ? ButtonVariant.Secondary : ButtonVariant.Primary}
              title={t('tryAgain')}
              onClick={leave(BORROW_NEW_PATH)}
              className="w-full max-w-none"
              data-testid="borrow-not-opened-again"
            />
          </div>
        }
      >
        <p className="mt-2 text-body-sm text-ink" data-testid="borrow-not-opened">
          {t(lostOnTheWay ? 'borrowNotOpenedSent' : 'borrowNotOpened')}
        </p>
      </FlowLayout>
    );
  }
  // The past of a loan that the recovery found is not known, and a loan that never opened has none.
  const known = borrowed > 0n && !loan.recovered;
  const rows = [
    ...(loan.returnedWei ? [{ label: t('borrowClosedBack'), value: ethText(unitsOf(loan.returnedWei), 'down') }] : []),
    ...(loan.sale ? [{ label: t('borrowSaleSold'), value: ethText(unitsOf(loan.sale.ethWei), 'up') }] : []),
    ...(known
      ? [
          { label: t('borrowClosedBorrowed'), value: usdcText(borrowed) },
          ...(interest > 0n ? [{ label: t('borrowClosedInterest'), value: usdcText(interest, 'up') }] : []),
          {
            label: t('borrowClosedOpen'),
            value: days > 0 ? String(days) : t('borrowClosedToday')
          }
        ]
      : [])
  ];
  return (
    <TransactionSuccessLayout
      headerTitle=""
      accent="borrow"
      title={t(loan.returnedWei ? 'borrowClosedTitle' : 'borrowClosedPlain')}
      primaryAction={{ label: t('done'), onClick: leave(EARN_PATH), testId: 'borrow-closed-done' }}
      secondaryAction={{
        label: t('borrowClosedAgain'),
        onClick: leave(BORROW_NEW_PATH),
        variant: ButtonVariant.Secondary
      }}
      onClose={leave(EARN_PATH)}
    >
      <ReceiptRows className="mt-6" rows={rows} />
    </TransactionSuccessLayout>
  );
};
