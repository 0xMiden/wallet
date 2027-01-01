import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import { Notice } from 'components/ui/Notice';
import { TextAction } from 'components/ui/TextAction';
import { RELAY_L1_CHAIN_IDS } from 'lib/remote-config/schema';
import { depositNetworkName } from 'screens/deposit-flow/pending-deposit-route';

import { NOTICE_ACTION } from './parts';
import { problemText } from './quote-facts';
import { type BorrowMarketChoice, marketLends } from './useBorrowMarket';
import type { QuoteProblem } from './useBorrowQuote';

interface QuoteNoticeProps {
  problem: QuoteProblem;
  chainId: number;
  /** A new loan only: with a fee that is too high, one tap moves the loan to a market with a low fee. */
  choice?: Pick<BorrowMarketChoice, 'options' | 'select'>;
  onRetry: () => void;
  className?: string;
}

/** Why the page has no quote, in one line, and the one thing that helps. */
export const QuoteNotice: FC<QuoteNoticeProps> = ({ problem, chainId, choice, onRetry, className }) => {
  const { t } = useTranslation();
  const [key, values] = problemText(problem, depositNetworkName(chainId));
  const cheap = choice?.options.find(
    ({ market, state }) => !RELAY_L1_CHAIN_IDS.has(market.chainId) && marketLends(state) && market.chainId !== chainId
  )?.market;
  const action = () => {
    switch (problem.code) {
      case 'fee-too-high':
        return (
          cheap && (
            <TextAction
              onClick={() => choice?.select(cheap.id)}
              className={NOTICE_ACTION}
              data-testid="borrow-use-other"
            >
              {t('borrowQuoteUseOther', { chain: depositNetworkName(cheap.chainId) })}
            </TextAction>
          )
        );
      case 'unavailable':
        return (
          <TextAction onClick={onRetry} className={NOTICE_ACTION} data-testid="borrow-quote-retry">
            {t('retry')}
          </TextAction>
        );
      default:
        return null;
    }
  };
  return (
    <Notice tone="warning" role="status" className={className} data-testid={`borrow-problem-${problem.code}`}>
      {t(key, values)}
      <div>{action()}</div>
    </Notice>
  );
};
