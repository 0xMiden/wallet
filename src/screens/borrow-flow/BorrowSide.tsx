import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/Button';
import { TokenLogo } from 'components/TokenLogo';
import { CardButton } from 'components/ui/Card';
import { Notice } from 'components/ui/Notice';
import { TokenAmount, UsdAmount } from 'components/ui/TokenAmount';
import { useNextBorrowAddress } from 'lib/borrow/hooks';
import { ethValueUsd } from 'lib/borrow/math';
import {
  BORROW_PRICE_DECIMALS,
  BORROW_USDC_DECIMALS,
  type BorrowLoanPhase,
  type BorrowLoanView
} from 'lib/borrow/types';
import { useAccount } from 'lib/miden/front';
import { navigate } from 'lib/woozie';
import { depositNetworkName, newDepositPath } from 'screens/deposit-flow/pending-deposit-route';

import { ethText, usdcText } from './format';
import { ethOfLoan, type LoanFacts, loanFacts } from './loan-facts';
import { MarketRow } from './MarketRow';
import { RoomBar, StaleNotice } from './parts';
import { BORROW_NEW_PATH, borrowActionPath, borrowLoanPath, FROM_CARD } from './paths';
import { RescueActions } from './RescueActions';
import { useBorrowFaucets, useBorrowFunds } from './useBorrowFunds';
import { marketLends, useBorrowMarket } from './useBorrowMarket';
import { useFastEthLimit } from './useBorrowQuote';
import { useLoanActions } from './useLoanActions';
import { largestOffer } from './useOffer';

const HERO = 'block truncate font-heading text-hero-value text-ink tabular-nums';

/** No loan yet: how much, in which market, and the one risk. */
const Intro: FC = () => {
  const { t } = useTranslation();
  const choice = useBorrowMarket();
  const { selected, isLoading, stale } = choice;
  const state = selected?.state;
  const { ethWei, feeMissing } = useBorrowFunds(selected?.market.chainId);
  // The amount page needs both, so they are ready when the user goes there.
  const { publicKey: accountId } = useAccount();
  const routeWei = useFastEthLimit(selected?.market, { accountId, address: useNextBorrowAddress(accountId) });
  if (!selected) return null;
  const empty = ethWei === 0n;
  const lends = marketLends(state);

  const problem = (): string | undefined => {
    switch (true) {
      case empty:
        return t('borrowIntroNoEth');
      case state === undefined:
        return isLoading ? undefined : t('borrowIntroNoPrice');
      case !lends:
        return t('borrowPoolClosed', { chain: depositNetworkName(selected.market.chainId) });
      case feeMissing:
        return t('insufficientFeeAssetShort');
      default:
        return undefined;
    }
  };
  const text = problem();
  const withEth = ethWei === undefined ? '—' : t('borrowIntroWith', { eth: ethText(ethWei, 'down') });

  return (
    <div className="flex flex-col gap-5" data-testid="borrow-intro">
      {text ? (
        <Notice tone="neutral" data-testid="borrow-intro-problem">
          {text}
        </Notice>
      ) : (
        <div>
          <h2 className="font-heading text-title-section text-muted">{t('borrowIntroUpTo')}</h2>
          {/* A dash holds the place of the amount until the balance and the price are here. */}
          {state && ethWei !== undefined ? (
            <TokenAmount
              amount={largestOffer(state, ethWei, routeWei).largest}
              decimals={BORROW_USDC_DECIMALS}
              rounding="down"
              grouping
              minimumFractionDigits={2}
              symbol="USDC"
              symbolClassName="text-muted text-title-section"
              className={HERO}
              data-testid="borrow-up-to"
            />
          ) : (
            <TokenAmount amount={undefined} className={HERO} />
          )}
          <p className="mt-1 text-body-sm text-muted">{withEth}</p>
        </div>
      )}
      {stale && <StaleNotice />}

      <Button
        accent="borrow"
        title={t(empty ? 'borrowIntroGetEth' : 'borrowIntroAction')}
        disabled={!empty && (text !== undefined || ethWei === undefined || !lends)}
        onClick={() => navigate(empty ? newDepositPath() : BORROW_NEW_PATH)}
        className="w-full max-w-none"
        data-testid="borrow-start"
      />

      <MarketRow choice={choice} className="-mx-4" />
      <p className="text-body-sm text-muted">{t('borrowIntroRiskBody')}</p>
    </div>
  );
};

const open = (path: string) => () => navigate(path);

/** An open loan: the debt, the room, and the one button that helps most now. */
const LoanCard: FC<{ facts: LoanFacts; alone: boolean }> = ({ facts, alone }) => {
  const { t } = useTranslation();
  const { loan, position, state, free, risk, blocked, stale } = facts;
  const faucets = useBorrowFaucets(loan.chainId);
  const actions = useLoanActions(facts);
  const rescue = risk !== undefined && risk.level !== 'calm' && !free;
  return (
    <div className="flex flex-col gap-3">
      <CardButton
        surface="outline"
        padding="tile"
        className="w-full"
        onClick={open(borrowLoanPath(loan.id))}
        data-testid="borrow-loan-card"
      >
        <div className="flex items-start justify-between gap-3">
          <h2 className="min-w-0 font-heading text-title-section text-muted">
            {t(free ? 'borrowLoanNoDebt' : 'borrowLoanOwe')}
          </h2>
          <Icon name={IconName.ChevronRightLucide} size="sm" fill="none" className="mt-0.5 shrink-0 text-muted" />
        </div>
        {position ? (
          <TokenAmount
            amount={position.debtUnits}
            decimals={BORROW_USDC_DECIMALS}
            rounding="up"
            grouping
            minimumFractionDigits={2}
            trimTrailingZeros={false}
            symbol="USDC"
            symbolClassName="text-muted text-title-section"
            className={HERO}
          />
        ) : (
          <TokenAmount amount={undefined} className={HERO} />
        )}
        {risk && !free && <RoomBar className="mt-3" level={risk.level} roomBps={risk.roomBps} />}
        {stale && <StaleNotice className="mt-2" />}
        {position && (
          <div className="mt-4 flex items-center justify-between gap-3 border-t border-hairline pt-3 text-body-sm text-muted">
            <span className="flex min-w-0 items-center gap-2">
              <TokenLogo faucetId={faucets.eth} size="sm" />
              <span className="truncate">
                {t('borrowLoanLocked', { eth: ethText(position.collateralWei, 'down') })}
              </span>
            </span>
            {state && (
              <UsdAmount
                amount={ethValueUsd(position.collateralWei, state)}
                decimals={BORROW_PRICE_DECIMALS}
                rounding="down"
                className="shrink-0 text-value text-ink tabular-nums"
              />
            )}
          </div>
        )}
      </CardButton>
      {alone && !free && rescue && <RescueActions loanId={loan.id} actions={actions} search={FROM_CARD} />}
      {alone && !free && !rescue && (
        <Button
          accent="borrow"
          title={t('borrowActRepayShort')}
          disabled={blocked || state === undefined}
          onClick={open(`${borrowActionPath(loan.id, 'repay')}${FROM_CARD}`)}
          className="w-full max-w-none"
          data-testid="borrow-card-action"
        />
      )}
    </div>
  );
};

const phaseText = (phase: BorrowLoanPhase): string => {
  switch (phase) {
    case 'opening':
      return 'borrowHomeOpening';
    case 'refused':
      return 'borrowHomeRefused';
    default:
      return 'borrowHomeClosing';
  }
};

/** A loan that opens, closes, was refused or ended: one row that goes to its page. */
const PhaseRow: FC<{ facts: LoanFacts }> = ({ facts }) => {
  const { t } = useTranslation();
  const { loan, phase } = facts;
  const faucets = useBorrowFaucets(loan.chainId);
  const ended = phase === 'ended';
  const left = ethOfLoan(facts);
  const usdc = facts.position?.idleUsdcUnits ?? 0n;
  const endedText = (): string => {
    switch (true) {
      case left > 0n:
        return t('borrowEndedCard', { eth: ethText(left, 'down'), chain: depositNetworkName(loan.chainId) });
      case usdc > 0n:
        return t('borrowIdle', { amount: usdcText(usdc, 'down') });
      case loan.sale !== undefined:
        return t('borrowEndedCardNone');
      default:
        return t('borrowEndedPaid');
    }
  };
  return (
    <CardButton
      surface="outline"
      padding="tile"
      className="w-full"
      onClick={open(borrowLoanPath(loan.id))}
      data-testid={ended ? 'borrow-ended-card' : 'borrow-loan-row'}
    >
      <div className="flex items-center gap-3">
        <TokenLogo faucetId={phase === 'opening' ? faucets.usdc : faucets.eth} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="text-row-title text-ink">{t(ended ? 'borrowEndedTitle' : 'borrowLoanTitle')}</div>
          <div className="text-caption text-muted">{ended ? endedText() : t(phaseText(phase))}</div>
        </div>
        <Icon name={IconName.ChevronRightLucide} size="sm" fill="none" className="shrink-0 text-muted" />
      </div>
    </CardButton>
  );
};

/** The Borrow side of the Earn tab. `loans` are the loans that are not closed. */
export const BorrowSide: FC<{ loans: readonly BorrowLoanView[]; canOpen: boolean }> = ({ loans, canOpen }) => {
  const { t } = useTranslation();
  if (loans.length === 0) return <Intro />;
  return (
    <div className="flex flex-col gap-3" data-testid="borrow-loans">
      {loans.map(view => {
        const facts = loanFacts(view);
        return facts.phase === 'open' ? (
          <LoanCard key={view.loan.id} facts={facts} alone={loans.length === 1} />
        ) : (
          <PhaseRow key={view.loan.id} facts={facts} />
        );
      })}
      {canOpen && (
        <Button
          variant={ButtonVariant.Secondary}
          title={t('borrowNewLoan')}
          onClick={open(BORROW_NEW_PATH)}
          className="w-full max-w-none"
          data-testid="borrow-new"
        />
      )}
    </div>
  );
};
