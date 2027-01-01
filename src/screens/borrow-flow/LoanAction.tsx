import React, { FC, useEffect, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { AmountInput } from 'components/AmountInput';
import { FlowLayout } from 'components/flow/FlowLayout';
import { NetworkModeBanner } from 'components/NetworkModeBanner';
import { SpendingLimitChallenge } from 'components/SpendingLimitChallenge';
import { Notice } from 'components/ui/Notice';
import { SwipeToConfirm } from 'components/ui/SwipeToConfirm';
import { TextAction } from 'components/ui/TextAction';
import { type LoanDeps, startLoanOperation } from 'lib/borrow/engine';
import { estimateSale, levelOf, type LoanActionKind, roomToFallBps, salePrice } from 'lib/borrow/math';
import type { LoanActionQuote } from 'lib/borrow/quote';
import type { BorrowMarketState, LoanPosition } from 'lib/borrow/types';
import { HistoryAction, navigate, Redirect, useLocation } from 'lib/woozie';

import {
  actionLimits,
  actionUnit,
  closesLoan,
  halfOf,
  positionAfter,
  quotedAmount,
  suggestedAmount,
  typedPart
} from './action-form';
import { ethText, inputText, percentText, priceText, usdcText } from './format';
import { type LoanFacts, loanFacts } from './loan-facts';
import { useLoanOfRoute } from './LoanPage';
import { AmountChip, AmountUnit, Change, levelInk, StaleNotice } from './parts';
import { borrowActionPath, borrowLoanPath, EARN_PATH, FROM_CARD } from './paths';
import { feeText } from './quote-facts';
import { QuoteNotice } from './QuoteNotice';
import { useBorrowFunds } from './useBorrowFunds';
import { isFresh, useActionQuote } from './useBorrowQuote';
import { useBorrowSubmit } from './useBorrowSubmit';
import { fromMiden } from './useLoanActions';
import { unitsOfText } from './useOffer';

const titleOf = (kind: LoanActionKind): string => {
  switch (kind) {
    case 'more':
      return 'borrowActMore';
    case 'take':
      return 'borrowActTake';
    case 'sell':
      return 'borrowActionSell';
    case 'repay':
      return 'borrowActRepayShort';
    case 'add':
      return 'borrowActAdd';
  }
};

const swipeOf = (kind: LoanActionKind): string => {
  switch (kind) {
    case 'more':
      return 'borrowReviewSwipe';
    case 'take':
      return 'borrowSwipeTake';
    case 'sell':
      return 'borrowSwipeSell';
    case 'repay':
      return 'borrowSwipeRepay';
    case 'add':
      return 'borrowSwipeAdd';
  }
};

const arrivalOf = ({ receiveEth, receiveUsdc }: LoanActionQuote): string | undefined => {
  switch (true) {
    case receiveEth !== undefined:
      return ethText(receiveEth.expected, 'down');
    case receiveUsdc !== undefined:
      return usdcText(receiveUsdc.expected, 'down');
    default:
      return undefined;
  }
};

interface FormProps {
  kind: LoanActionKind;
  facts: LoanFacts;
  position: LoanPosition;
  state: BorrowMarketState;
  onSign: (quote: LoanActionQuote, deps: LoanDeps) => Promise<void>;
  onDone: () => void;
}

/** One page for each action: the amount, what it changes, what it costs, and the signature. */
const ActionForm: FC<FormProps> = ({ kind, facts, position, state, onSign, onDone }) => {
  const { t } = useTranslation();
  const { loan, risk, free, stale } = facts;
  const back = useBackWithFallback(borrowLoanPath(loan.id));
  const { faucets, ethWei, usdcUnits, feeMissing } = useBorrowFunds(loan.chainId);
  const { symbol, decimals, typedDecimals } = actionUnit(kind);
  const inUsdc = symbol === 'USDC';
  const has = inUsdc ? usdcUnits : ethWei;
  const textOf = (units: bigint) => (inUsdc ? usdcText(units, 'down') : ethText(units, 'down'));
  // The limit of one sale that a quote named. A newer market state gives its own limit, and replaces it.
  const [saleLimit, setSaleLimit] = useState<{ wei: bigint; readAt: number }>();
  const funds = { ethWei: ethWei ?? 0n, usdcUnits: usdcUnits ?? 0n };
  const limits = actionLimits(
    kind,
    position,
    state,
    funds,
    saleLimit?.readAt === state.readAt ? saleLimit.wei : undefined
  );
  const { most, short, rescues, partOnly } = limits;

  const [typed, setTyped] = useState(() => {
    const suggested = suggestedAmount(limits, risk?.level ?? 'calm');
    return suggested === undefined ? '' : inputText(suggested, decimals);
  });
  const amount = unitsOfText(typed, decimals);
  const over = amount > most;
  const ready = amount > 0n && !over;
  const closes = ready && closesLoan(kind, amount, limits, position, state);
  const { quote, problem, refresh } = useActionQuote(
    ready ? { state, position, kind, amount: quotedAmount(kind, amount, position), closes } : undefined,
    loan
  );
  // The price moved, and one sale can take less now. The field goes to the new limit, and the user reviews it again.
  const largestWei = problem?.code === 'above-sale-limit' ? problem.largestWei : undefined;
  const { readAt } = state;
  useEffect(() => {
    if (largestWei === undefined) return;
    setSaleLimit({ wei: largestWei, readAt });
    setTyped(inputText(typedPart(kind, largestWei), decimals));
  }, [largestWei, readAt, kind, decimals]);
  const affordable = !quote?.send || (has !== undefined && quote.send.units <= has);
  const after = ready ? (quote?.position ?? positionAfter(kind, amount, closes, position, state)) : position;
  const nextRoom = roomToFallBps(after, state);
  const showRisk = !free && !closes && risk !== undefined;
  const loss = ready && !closes && (kind === 'more' || kind === 'take') ? estimateSale(after, state) : null;
  const noFee = fromMiden(kind) && feeMissing;

  const { submit, busy, error, challengeProps, leave } = useBorrowSubmit<LoanActionQuote>({ onBack: back, onDone });
  const refreshQuote = () => refresh().catch(console.error);
  const sign = () => {
    if (!quote) return;
    if (!isFresh(quote)) {
      refreshQuote();
      return;
    }
    submit({
      quote,
      spends: quote.send ? [{ faucetId: quote.send.faucetId, amount: quote.send.midenUnits }] : [],
      reason: t('borrowConfirmChange'),
      run: async (reviewed, deps) => {
        await onSign(reviewed, deps);
        return { loanId: loan.id };
      }
    }).catch(console.error);
  };

  const chips =
    rescues.length > 0
      ? [
          ...rescues.map(({ amount: value, roomBps }) => ({
            label: t('borrowActionRoomChip', { percent: percentText(roomBps) }),
            value
          })),
          ...(partOnly ? [{ label: t('max'), value: most }] : [])
        ]
      : [
          { label: t('borrowActionHalf'), value: halfOf(most, kind) },
          { label: t(limits.endsLoan ? 'all' : 'max'), value: most }
        ];
  const partText = t('borrowActionSellPart', { amount: textOf(most) });
  const inputError = (): string | undefined => {
    switch (true) {
      case over && partOnly:
        return partText;
      case over:
        return t(kind === 'add' || short ? 'borrowActionOverHave' : 'borrowActionOver', { amount: textOf(most) });
      case ready && !affordable:
        return t('borrowActionOverFees', { amount: textOf(has ?? 0n) });
      default:
        return undefined;
    }
  };
  const arrival = quote && arrivalOf(quote);
  const parts = quote?.returnParts ?? 1;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <NetworkModeBanner />
      <FlowLayout
        title={t(titleOf(kind))}
        onBack={leave}
        footer={
          <div className="flex flex-col gap-3">
            {error && (
              <Notice errorId={error} tone="negative" role="alert" data-testid="borrow-sign-error">
                {t(error)}
              </Notice>
            )}
            <SwipeToConfirm
              label={t(closes ? 'borrowSwipeAll' : swipeOf(kind))}
              accent="borrow"
              disabled={!ready || !quote || !affordable || noFee}
              loading={busy}
              data-testid="borrow-act-sign"
              onConfirm={sign}
            />
          </div>
        }
      >
        <AmountInput
          value={typed}
          onValueChange={value => setTyped(value ?? '')}
          preservePrecision
          decimalsLimit={typedDecimals}
          maxLength={14}
          placeholder="0"
          accent="borrow"
          aria-label={t(titleOf(kind))}
          data-testid="borrow-act-amount"
          showDivider={false}
          errorId={null}
          error={inputError()}
          errorInPlace
          unitControl={<AmountUnit faucetId={inUsdc ? faucets.usdc : faucets.eth} symbol={symbol} />}
          helper={
            <span className="text-body-sm text-muted">
              {fromMiden(kind)
                ? t('borrowActionHave', { amount: has === undefined ? '—' : textOf(has) })
                : t('borrowAmountUpTo', { amount: textOf(most) })}
            </span>
          }
        />
        <div className="mt-3 flex flex-wrap gap-2">
          {chips.map(chip => (
            <AmountChip
              key={chip.label}
              label={chip.label}
              on={amount > 0n && amount === chip.value}
              disabled={most <= 0n}
              onClick={() => setTyped(inputText(chip.value, decimals))}
            />
          ))}
        </div>

        {partOnly && amount === most && (
          <p className="mt-3 text-body-sm text-muted" data-testid="borrow-act-part">
            {partText}
          </p>
        )}
        {noFee && (
          <Notice tone="warning" className="mt-4" data-testid="borrow-blocked">
            {t('insufficientFeeAssetShort')}
          </Notice>
        )}
        {problem && largestWei === undefined && (
          <QuoteNotice problem={problem} chainId={loan.chainId} onRetry={refreshQuote} className="mt-4" />
        )}
        {stale && <StaleNotice className="mt-3" />}

        <div className="mt-5 divide-y divide-hairline border-y border-hairline" data-testid="borrow-act-facts">
          {showRisk && (
            <>
              <Change
                label={t('borrowActionRoom')}
                from={percentText(risk.roomBps)}
                to={ready ? percentText(nextRoom) : undefined}
                tone={levelInk(levelOf(nextRoom))}
                data-testid="borrow-act-room"
              />
              <Change
                label={t('borrowSellsBelow')}
                from={priceText(risk.salePrice)}
                to={ready ? priceText(salePrice(after, state)) : undefined}
                data-testid="borrow-act-price"
              />
            </>
          )}
          {loss && (
            <Change
              label={t('borrowActionLoss')}
              from={<span className="text-negative-tint-ink">{ethText(loss.ethWei, 'up')}</span>}
              data-testid="borrow-risk"
            />
          )}
          <Change
            label={t('borrowLoanOwe')}
            from={usdcText(position.debtUnits, 'up')}
            to={ready && after.debtUnits !== position.debtUnits ? usdcText(after.debtUnits, 'up') : undefined}
          />
          <Change
            label={t('borrowDetailLocked')}
            from={ethText(position.collateralWei, 'down')}
            to={
              ready && after.collateralWei !== position.collateralWei ? ethText(after.collateralWei, 'down') : undefined
            }
          />
          {arrival && <Change label={t('borrowArrives')} from={arrival} data-testid="borrow-act-arrives" />}
          {ready && (
            <Change
              label={t('borrowReviewFees')}
              from={
                <span className={quote?.aboveUsualFee ? 'text-pending-tint-ink' : undefined}>
                  {quote ? t('borrowAmountUpTo', { amount: feeText(quote.feesMicroUsd) }) : '—'}
                </span>
              }
              data-testid="borrow-act-fee"
            />
          )}
        </div>
        {parts > 1 && (
          <p className="mt-2 text-body-sm text-muted" data-testid="borrow-act-parts">
            {t('borrowReturnParts', { count: parts })}
          </p>
        )}
        {short && (
          <div className="mt-3">
            <p className="text-body-sm text-muted">{t('borrowActionShort')}</p>
            <TextAction
              onClick={() => navigate(`${borrowActionPath(loan.id, 'sell')}${FROM_CARD}`, HistoryAction.Replace)}
              data-testid="borrow-act-short"
            >
              {t('borrowActionSell')}
            </TextAction>
          </div>
        )}
      </FlowLayout>
      {challengeProps && <SpendingLimitChallenge {...challengeProps} />}
    </div>
  );
};

export const LoanAction: FC<{ loanId: string; kind: LoanActionKind }> = ({ loanId, kind }) => {
  const { t } = useTranslation();
  const { view, missing } = useLoanOfRoute(loanId);
  const { search } = useLocation();
  const toLoan = useBackWithFallback(borrowLoanPath(loanId));
  // The engine changes the loan while the page still moves out. The page keeps the values that the user signed.
  const [signed, setSigned] = useState<LoanFacts>();
  const facts = signed ?? (view && loanFacts(view));
  if (missing && !signed) return <Redirect to={EARN_PATH} />;
  if (!facts) return null;
  const { position, state, blocked, loan, unread } = facts;
  if (loan.phase !== 'open' || blocked) return <Redirect to={borrowLoanPath(loanId)} />;
  // A cold open has no values for a moment. Only a read that failed sends the user to the loan, which says why.
  if (!position || !state)
    return unread ? (
      <FlowLayout title={t(titleOf(kind))} onBack={toLoan} footer={null}>
        {null}
      </FlowLayout>
    ) : (
      <Redirect to={borrowLoanPath(loanId)} />
    );
  const sign = async (quote: LoanActionQuote, deps: LoanDeps) => {
    setSigned(facts);
    try {
      await startLoanOperation(loanId, quote, deps);
    } catch (error) {
      setSigned(undefined);
      throw error;
    }
  };
  const done = () => {
    switch (search) {
      case FROM_CARD:
        navigate(borrowLoanPath(loanId), HistoryAction.Replace);
        break;
      default:
        toLoan();
    }
  };
  return <ActionForm kind={kind} facts={facts} position={position} state={state} onSign={sign} onDone={done} />;
};
