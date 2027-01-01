import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { AmountInput } from 'components/AmountInput';
import { Button } from 'components/Button';
import { FlowLayout } from 'components/flow/FlowLayout';
import { TokenLogo } from 'components/TokenLogo';
import { Notice } from 'components/ui/Notice';
import { Pill } from 'components/ui/Pill';
import { Slider } from 'components/ui/Slider';
import { TokenAmount } from 'components/ui/TokenAmount';
import { ethValueUsd } from 'lib/borrow/math';
import { BORROW_ETH_DECIMALS, BORROW_USDC_DECIMALS } from 'lib/borrow/types';
import { navigate } from 'lib/woozie';
import { depositNetworkName, newDepositPath } from 'screens/deposit-flow/pending-deposit-route';

import { useBorrowDraftStore } from './draft';
import { useReturnToBorrow } from './earn-side';
import { inputText, percentText, priceText, usdcText, usdText } from './format';
import { MarketRow } from './MarketRow';
import { AmountUnit, Change, StaleNotice } from './parts';
import { BORROW_REVIEW_PATH, EARN_PATH } from './paths';
import { QuoteNotice } from './QuoteNotice';
import { marketLends } from './useBorrowMarket';
import { ltvOfLock, type OfferNumbers, useOffer } from './useOffer';

/** The slider counts in millionths of an ETH, so its numbers stay exact. */
const SLIDER_WEI = 10n ** 12n;
const sliderOf = (wei: bigint): number => Number(wei / SLIDER_WEI);
/** With less than this part of the ETH to choose from, a slider has no use. */
const CHOICE_PARTS = 100n;

const tooMuchText = (limitedBy: OfferNumbers['limitedBy']): string => {
  switch (limitedBy) {
    case 'eth':
      return 'borrowAmountTooMuch';
    case 'route':
      return 'borrowAmountRouteMax';
    case 'pool':
      return 'borrowAmountPoolMax';
  }
};

/** What the user locks for the loan, and what that means for the one risk. */
const Lock: FC<{ numbers: OfferNumbers; faucetId: string | undefined; onLock: (wei: bigint) => void }> = ({
  numbers,
  faucetId,
  onLock
}) => {
  const { t } = useTranslation();
  const { state, lockWei, leastWei, mostWei, roomBps, salePrice } = numbers;
  const room = mostWei - leastWei;
  return (
    <div className="mt-6" data-testid="borrow-lock-block">
      <div className="flex items-baseline justify-between gap-3">
        <span className="flex items-center gap-2 text-body-sm text-muted">
          <TokenLogo faucetId={faucetId} size="sm" />
          {t('borrowAmountLock')}
        </span>
        <span className="text-right text-value text-ink tabular-nums">
          <TokenAmount
            amount={lockWei}
            decimals={BORROW_ETH_DECIMALS}
            rounding="up"
            symbol="ETH"
            minimumFractionDigits={4}
          />
          <span className="ml-2 text-muted">{usdText(ethValueUsd(lockWei, state), 'up')}</span>
        </span>
      </div>
      {room * CHOICE_PARTS > mostWei ? (
        <>
          <Slider
            accent="borrow"
            className="mt-2"
            aria-label={t('borrowAmountLockSlider')}
            data-testid="borrow-lock"
            min={sliderOf(leastWei)}
            max={sliderOf(mostWei)}
            step={Math.max(1, Math.round(sliderOf(room) / 200))}
            value={sliderOf(lockWei)}
            onChange={value => onLock(BigInt(Math.round(value)) * SLIDER_WEI)}
          />
          <div className="flex justify-between text-caption text-muted">
            <span>{t('borrowAmountLeast')}</span>
            <span>{t('borrowAmountMost')}</span>
          </div>
        </>
      ) : (
        <p className="mt-1 text-caption text-muted">{t('borrowAmountAll')}</p>
      )}
      <div className="mt-4 divide-y divide-hairline border-y border-hairline" aria-live="polite">
        <Change label={t('borrowActionRoom')} from={percentText(roomBps)} data-testid="borrow-room" />
        <Change label={t('borrowSellsBelow')} from={priceText(salePrice)} data-testid="borrow-sale-price" />
      </div>
    </div>
  );
};

/** How much, in which market, and how much ETH to lock. Each number comes from the last market state at once. */
export const OpenAmount: FC = () => {
  const { t } = useTranslation();
  useReturnToBorrow();
  const back = useBackWithFallback(EARN_PATH);
  const write = useBorrowDraftStore(store => store.write);
  const { accountId, market, funds, typed, numbers, quote } = useOffer();
  const { selected, isLoading, stale } = market;
  const { faucets, ethWei, feeMissing } = funds;
  const empty = ethWei === 0n;
  const lends = marketLends(selected?.state);
  const valid = numbers !== undefined && numbers.amount > 0n && !numbers.tooMuch;
  const ready = valid && lends && !feeMissing && quote.problem === undefined;
  const setAmount = (usdc: string) => write(accountId, { usdc });

  const blocked = (): string | undefined => {
    switch (true) {
      case empty:
        return t('borrowIntroNoEth');
      case selected === undefined:
        return t('borrowNotAvailable');
      case selected?.state === undefined:
        return isLoading ? undefined : t('borrowIntroNoPrice');
      case !lends:
        return t('borrowPoolClosed', { chain: depositNetworkName(selected?.market.chainId ?? 0) });
      case feeMissing:
        return t('insufficientFeeAssetShort');
      default:
        return undefined;
    }
  };
  const notice = blocked();

  return (
    <FlowLayout
      title={t('borrowIntroAction')}
      onBack={back}
      footer={
        <Button
          accent="borrow"
          title={t(empty ? 'borrowIntroGetEth' : 'continue')}
          disabled={!empty && !ready}
          onClick={() => navigate(empty ? newDepositPath() : BORROW_REVIEW_PATH)}
          className="w-full max-w-none"
          data-testid="borrow-continue"
        />
      }
    >
      <MarketRow choice={market} className="-mx-4 mb-2" />
      <AmountInput
        label={<span className="text-body-sm text-muted">{t('borrowAmountLabel')}</span>}
        value={typed}
        onValueChange={value => setAmount(value ?? '')}
        preservePrecision
        decimalsLimit={2}
        maxLength={12}
        placeholder="0"
        accent="borrow"
        autoFocus
        aria-label={t('borrowIntroAction')}
        data-testid="borrow-amount"
        showDivider={false}
        errorId={null}
        error={
          numbers?.tooMuch && !notice
            ? t(tooMuchText(numbers.limitedBy), { amount: usdcText(numbers.largest, 'down') })
            : undefined
        }
        errorInPlace
        unitControl={<AmountUnit faucetId={faucets.usdc} symbol="USDC" />}
        helper={
          <span className="flex items-center gap-2 text-body-sm text-muted">
            {t('borrowAmountUpTo', { amount: numbers ? usdcText(numbers.largest, 'down') : '—' })}
            {numbers && numbers.largest > 0n && (
              <Pill
                size="sm"
                tone="neutral"
                onClick={() => setAmount(inputText(numbers.largest, BORROW_USDC_DECIMALS))}
                data-testid="borrow-max"
              >
                {t('max')}
              </Pill>
            )}
          </span>
        }
      />

      {notice && (
        <Notice tone="warning" className="mt-4" data-testid="borrow-blocked">
          {notice}
        </Notice>
      )}
      {stale && <StaleNotice className="mt-3" />}
      {valid && !notice && quote.problem && selected && (
        <QuoteNotice
          problem={quote.problem}
          chainId={selected.market.chainId}
          choice={market}
          onRetry={() => quote.refresh().catch(console.error)}
          className="mt-4"
        />
      )}
      {valid && lends && (
        <Lock
          numbers={numbers}
          faucetId={faucets.eth}
          onLock={wei => write(accountId, { ltvBps: ltvOfLock(wei, numbers) })}
        />
      )}
    </FlowLayout>
  );
};
