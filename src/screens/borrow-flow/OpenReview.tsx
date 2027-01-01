import React, { FC, useState } from 'react';

import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Icon, IconName } from 'app/icons/v2';
import { FlowLayout } from 'components/flow/FlowLayout';
import { NetworkModeBanner } from 'components/NetworkModeBanner';
import { SpendingLimitChallenge } from 'components/SpendingLimitChallenge';
import { TokenLogo } from 'components/TokenLogo';
import { DetailCard, DetailDisclosure, DetailRow } from 'components/ui/DetailCard';
import { Hero } from 'components/ui/Hero';
import { Notice } from 'components/ui/Notice';
import { SwipeToConfirm } from 'components/ui/SwipeToConfirm';
import { openLoan } from 'lib/borrow/engine';
import { estimateSale, interestFor, roomToFallBps, salePrice } from 'lib/borrow/math';
import type { OpenLoanQuote } from 'lib/borrow/quote';
import { HistoryAction, navigate, Redirect } from 'lib/woozie';
import { depositNetworkName } from 'screens/deposit-flow/pending-deposit-route';

import { useBorrowDraftStore } from './draft';
import { ethText, marketTitle, percentText, priceText, rateText, usdcText } from './format';
import { StaleNotice } from './parts';
import { BORROW_NEW_PATH, borrowLoanPath } from './paths';
import { feeText } from './quote-facts';
import { QuoteNotice } from './QuoteNotice';
import { marketLends } from './useBorrowMarket';
import { isFresh } from './useBorrowQuote';
import { useBorrowSubmit } from './useBorrowSubmit';
import { type Offer, type OfferNumbers, useOffer } from './useOffer';

const DAYS_OF_MONTH = 30;

/**
 * One headline, the interest, the one risk, and the rest behind Details. The first frame comes from the numbers of
 * the amount page, and the quote of that page takes their place when it is there.
 */
export const OpenReview: FC = () => {
  const { t } = useTranslation();
  const back = useBackWithFallback(BORROW_NEW_PATH);
  const clear = useBorrowDraftStore(store => store.clear);
  // The signature clears the draft while the page moves out. The page keeps the offer that the user signed.
  const [signed, setSigned] = useState<Offer>();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const live = useOffer();
  const { accountId, market, funds, numbers, quote: liveQuote } = signed ?? live;
  const { quote, problem, refresh } = liveQuote;
  const chainId = market.selected?.market.chainId;
  const { submit, busy, error, challengeProps, leave } = useBorrowSubmit<OpenLoanQuote>({
    onBack: back,
    onDone: loanId => {
      // The store draws its change before a normal state change, and a page with no amount goes to the amount page.
      flushSync(() => setSigned(live));
      navigate(borrowLoanPath(loanId), HistoryAction.Replace);
      clear();
    }
  });

  if (!signed && !/[1-9]/.test(live.typed)) return <Redirect to={BORROW_NEW_PATH} />;

  const lends = marketLends(market.selected?.state);
  const affordable = !quote || (funds.ethWei !== undefined && quote.send.units <= funds.ethWei);
  const fits = numbers !== undefined && !numbers.tooMuch && affordable;
  const blocked = (): string | undefined => {
    switch (true) {
      case numbers === undefined:
        return market.isLoading || funds.ethWei === undefined ? undefined : t('borrowIntroNoPrice');
      case !lends:
        return t('borrowPoolClosed', { chain: depositNetworkName(chainId ?? 0) });
      case !fits:
        return t('borrowReviewStale');
      case funds.feeMissing:
        return t('insufficientFeeAssetShort');
      default:
        return undefined;
    }
  };
  const notice = blocked();
  const retry = () => refresh().catch(console.error);

  const sign = () => {
    if (!quote) return;
    if (!isFresh(quote)) {
      retry();
      return;
    }
    submit({
      quote,
      spends: [{ faucetId: quote.send.faucetId, amount: quote.send.midenUnits }],
      reason: t('borrowConfirmOpen'),
      run: (reviewed, deps) => openLoan({ quote: reviewed, accountId }, deps)
    }).catch(console.error);
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <NetworkModeBanner />
      <FlowLayout
        title={t('borrowReviewTitle')}
        headerAlign="center"
        onBack={leave}
        footer={
          <div className="flex flex-col gap-3">
            {error && (
              <Notice errorId={error} tone="negative" role="alert" data-testid="borrow-sign-error">
                {t(error)}
              </Notice>
            )}
            <SwipeToConfirm
              label={t('borrowReviewSwipe')}
              accent="borrow"
              disabled={!fits || notice !== undefined || !quote}
              loading={busy}
              data-testid="borrow-sign"
              onConfirm={sign}
            />
          </div>
        }
      >
        {notice && (
          <Notice tone="warning" className="mb-4" data-testid="borrow-blocked">
            {notice}
          </Notice>
        )}
        {problem && chainId !== undefined && !notice && (
          <QuoteNotice problem={problem} chainId={chainId} choice={market} onRetry={retry} className="mb-4" />
        )}
        {market.stale && <StaleNotice className="mb-3" />}
        {/* The same headline as Review Swap: what goes out, and what comes back. */}
        <Hero
          className="face-heading mt-3"
          visual={
            <span className="flex items-center -space-x-3" aria-hidden="true">
              <TokenLogo faucetId={funds.faucets.eth} size="lg" />
              <span className="rounded-full ring-[3px] ring-page">
                <TokenLogo faucetId={funds.faucets.usdc} size="lg" />
              </span>
            </span>
          }
          value={
            <h2 className="text-hero-name" data-testid="borrow-headline">
              <span className="inline-block">
                {numbers ? ethText(quote?.send.units ?? numbers.lockWei, 'up') : '—'}
              </span>{' '}
              <span className="inline-block">
                <Icon
                  name={IconName.ArrowRight}
                  fill="currentColor"
                  className="mr-1.5 inline size-5 align-[-2px] text-muted"
                  aria-hidden
                />
                {numbers ? usdcText(quote?.receive.expected ?? numbers.amount, 'down') : '—'}
              </span>
            </h2>
          }
        />
        {numbers && <Facts numbers={numbers} quote={quote} open={detailsOpen} onOpenChange={setDetailsOpen} />}
      </FlowLayout>
      {challengeProps && <SpendingLimitChallenge {...challengeProps} />}
    </div>
  );
};

interface FactsProps {
  numbers: OfferNumbers;
  quote: OpenLoanQuote | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const Facts: FC<FactsProps> = ({ numbers, quote, open, onOpenChange }) => {
  const { t } = useTranslation();
  const { state, amount } = numbers;
  const position = quote?.position ?? numbers.position;
  const loss = estimateSale(position, state);
  const fees = quote ? t('borrowAmountUpTo', { amount: feeText(quote.feesMicroUsd) }) : '—';
  const least = quote ? usdcText(quote.receive.minimum, 'down') : '—';
  return (
    <DetailCard className="mt-6" data-testid="borrow-facts">
      <DetailRow label={t('borrowReviewInterest')}>
        {t('borrowReviewInterestValue', { rate: rateText(state.borrowRate) })}
      </DetailRow>
      {/* The one risk. It stays in view, so the loss is clear before the signature. */}
      {loss && (
        <DetailRow
          label={t('borrowSellsBelow')}
          sub={
            <span className="text-negative-tint-ink">{t('borrowReviewLoss', { eth: ethText(loss.ethWei, 'up') })}</span>
          }
          data-testid="borrow-risk"
        >
          {t('borrowReviewSaleValue', {
            price: priceText(salePrice(position, state)),
            percent: percentText(roomToFallBps(position, state))
          })}
        </DetailRow>
      )}
      <DetailDisclosure
        title={t('details')}
        summary={t('borrowReviewSummary', marketTitle(state.market))}
        open={open}
        onOpenChange={onOpenChange}
        data-testid="borrow-details"
      >
        <DetailRow label={t('borrowLoanOwe')}>{usdcText(amount, 'up')}</DetailRow>
        <DetailRow label={t('borrowReviewMonth')}>
          {t('borrowAbout', { amount: usdcText(interestFor(amount, state, DAYS_OF_MONTH), 'up') })}
        </DetailRow>
        <DetailRow label={t('borrowReviewFees')} data-testid="borrow-fees">
          {fees}
        </DetailRow>
        <DetailRow label={t('borrowReviewLeast')}>{least}</DetailRow>
        <DetailRow label={t('borrowReviewDue')}>{t('borrowReviewDueValue')}</DetailRow>
        <DetailRow label={t('borrowReviewSeen')}>{t('borrowReviewSeenValue')}</DetailRow>
      </DetailDisclosure>
    </DetailCard>
  );
};
