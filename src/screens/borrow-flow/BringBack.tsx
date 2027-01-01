import React, { FC, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Button, ButtonVariant } from 'components/Button';
import { DetailCard, DetailRow } from 'components/ui/DetailCard';
import { Notice } from 'components/ui/Notice';
import { SwipeToConfirm } from 'components/ui/SwipeToConfirm';
import { confirmSensitiveAction } from 'lib/biometric';
import { bringBack, startLoanOperation } from 'lib/borrow/engine';
import { probeHardwareProtector } from 'lib/miden/back/protector-probe';
import { useMidenContext } from 'lib/miden/front/client';
import { zustandProvider } from 'lib/miden/front/guardian-sync';
import { Drawer, DrawerContent, DrawerFooter, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

import { ethText, usdcText } from './format';
import type { LoanFacts } from './loan-facts';
import { feeText, networkMaximum } from './quote-facts';
import { QuoteNotice } from './QuoteNotice';
import { isFresh, useActionQuote, useReturnQuote } from './useBorrowQuote';
import { SMALL_UNITS } from './useLoanActions';
import { useCommand } from './useLoanCommand';

interface Returnable {
  /** ETH that Aave still holds for a loan with no debt. Only the action `take` can free it. */
  inAaveWei: bigint;
  /** ETH that is free: at the loan address, and on its way back. `wethWei` is the part of it that is WETH. */
  wei: bigint;
  wethWei: bigint;
  usdcUnits: bigint;
}

/** The money of a loan that the user can bring back to Miden now. */
export function returnable({
  position,
  loan,
  lockedWei
}: Pick<LoanFacts, 'position' | 'loan' | 'lockedWei'>): Returnable {
  if (!position) return { inAaveWei: 0n, wei: lockedWei, wethWei: 0n, usdcUnits: 0n };
  const { collateralWei, idleEthWei, idleWethWei, idleUsdcUnits } = position;
  return {
    inAaveWei: loan.phase === 'open' ? 0n : collateralWei,
    wei: idleEthWei + idleWethWei + lockedWei,
    wethWei: idleWethWei,
    usdcUnits: idleUsdcUnits
  };
}

/**
 * The quote of the one way that fits. With ETH in Aave it is a `take` of all of it, which also sends the free ETH. In
 * all other cases it is a return of the free money.
 */
function useWayBack({ loan, state, position }: LoanFacts, { inAaveWei, wei, wethWei, usdcUnits }: Returnable) {
  const takes = inAaveWei > 0n;
  const has = wei > 0n || usdcUnits > 0n;
  const take = useActionQuote(
    state && position && takes ? { state, position, kind: 'take', amount: inAaveWei, closes: false } : undefined,
    loan
  );
  const free = useReturnQuote(state && has && !takes ? { state, wei, wethWei, usdcUnits } : undefined, loan);
  return takes ? take : free;
}

/** What comes back, its fee, and the swipe. */
const Sheet: FC<{ facts: LoanFacts; onDone: () => void }> = ({ facts, onDone }) => {
  const { t } = useTranslation();
  const { signTransaction } = useMidenContext();
  const { busy, failed, run } = useCommand();
  const { loan, state } = facts;
  const money = returnable(facts);
  const allWei = money.inAaveWei + money.wei;
  const { quote, problem, refresh } = useWayBack(facts, money);
  const refreshQuote = () => refresh().catch(console.error);
  // An amount that cannot pay its own fee stays at the loan address.
  const staysWei = quote?.kind === 'return' ? quote.staysWei : 0n;
  // A `take` also sends the free USDC back. Its quote has no line for that, so the page says "up to".
  const takes = money.inAaveWei > 0n;
  const tooSmall = takes && money.usdcUnits < SMALL_UNITS ? money.usdcUnits : 0n;
  const staysUsdc = quote?.kind === 'return' ? quote.staysUsdcUnits : tooSmall;
  const stays = [
    ...(staysWei > 0n ? [ethText(staysWei, 'down')] : []),
    ...(staysUsdc > 0n ? [usdcText(staysUsdc, 'down')] : [])
  ];
  const parts = quote?.returnParts ?? 1;
  const ethBack = ethText(quote?.receiveEth?.expected ?? allWei, 'down');
  const usdcBack = takes
    ? t('borrowAmountUpTo', { amount: usdcText(money.usdcUnits, 'down') })
    : usdcText(quote?.receiveUsdc?.expected ?? money.usdcUnits, 'down');
  const fee = quote ? t('borrowAmountUpTo', { amount: feeText(networkMaximum(quote)) }) : '—';

  const sign = () => {
    if (!quote) return;
    if (!isFresh(quote)) {
      refreshQuote();
      return;
    }
    run(async () => {
      if (!(await confirmSensitiveAction(t('borrowConfirmReturn'), probeHardwareProtector))) return;
      switch (quote.kind) {
        case 'return':
          await bringBack(loan.id, quote);
          break;
        default:
          await startLoanOperation(loan.id, quote, {
            signTransaction,
            guardianProvider: zustandProvider,
            onStarted: onDone
          });
      }
      onDone();
    });
  };

  return (
    <div data-testid="borrow-return-sheet">
      <DrawerHeader>
        <DrawerTitle>{t('borrowReturnTitle')}</DrawerTitle>
      </DrawerHeader>
      <div className="px-4">
        {!state && <Notice tone="warning">{t('borrowActNoPrice')}</Notice>}
        {problem && <QuoteNotice problem={problem} chainId={loan.chainId} onRetry={refreshQuote} />}
        <DetailCard rule={false} data-testid="borrow-return-facts">
          {allWei > staysWei && (
            <DetailRow
              label={t('borrowArrives')}
              sub={parts > 1 ? t('borrowReturnParts', { count: parts }) : undefined}
              data-testid="borrow-return-eth"
            >
              {ethBack}
            </DetailRow>
          )}
          {money.usdcUnits > staysUsdc && (
            <DetailRow label={t('borrowArrives')} data-testid="borrow-return-usdc">
              {usdcBack}
            </DetailRow>
          )}
          <DetailRow label={t('networkFee')} data-testid="borrow-return-fee">
            {fee}
          </DetailRow>
        </DetailCard>
        {stays.length > 0 && (
          <p className="mt-2 text-body-sm text-muted" data-testid="borrow-return-small">
            {t('borrowReturnSmall', { amount: stays.join(' + ') })}
          </p>
        )}
      </div>
      <DrawerFooter className="flex flex-col gap-3">
        {failed && (
          <Notice errorId="borrowTryAgain" tone="negative" role="alert" data-testid="borrow-return-failed">
            {t('borrowTryAgain')}
          </Notice>
        )}
        <SwipeToConfirm
          label={t('borrowReturnSwipe')}
          accent="borrow"
          disabled={!quote || (!quote.receiveEth && !quote.receiveUsdc)}
          loading={busy}
          data-testid="borrow-return-sign"
          onConfirm={sign}
        />
      </DrawerFooter>
    </div>
  );
};

/** The button that gives the money of a loan back, with its short review in a sheet. */
export const BringBack: FC<{ facts: LoanFacts; secondary?: boolean; disabled?: boolean; 'data-testid': string }> = ({
  facts,
  secondary = false,
  disabled = false,
  'data-testid': testId
}) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant={secondary ? ButtonVariant.Secondary : ButtonVariant.Primary}
        accent="borrow"
        title={t('borrowBringBack')}
        disabled={disabled}
        onClick={() => setOpen(true)}
        className="w-full max-w-none"
        data-testid={testId}
      />
      <Drawer open={open} onOpenChange={setOpen} screenKey="borrow-return">
        <DrawerContent className="pb-[calc(0.5rem+env(safe-area-inset-bottom))]" aria-describedby={undefined}>
          <Sheet facts={facts} onDone={() => setOpen(false)} />
        </DrawerContent>
      </Drawer>
    </>
  );
};
