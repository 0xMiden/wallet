import React, { FC, ReactNode } from 'react';

import BigNumber from 'bignumber.js';
import { Trans, useTranslation } from 'react-i18next';

import { formatMoneyAmount } from './transactionUtils';

/** One side of a bridge, formatted. A token of no known scale is named without its amount. */
export interface DepositSide {
  amount?: string;
  symbol: string;
}

const sideText = ({ amount, symbol }: DepositSide): string => (amount ? `${amount} ${symbol}` : symbol);

const sameAmount = (first: string | undefined, second: string | undefined): boolean => {
  if (first === undefined || second === undefined) return first === second;
  const a = new BigNumber(first.replace(/,/g, ''));
  const b = new BigNumber(second.replace(/,/g, ''));
  return a.isFinite() && b.isFinite() ? a.eq(b) : first === second;
};

/**
 * The amount a bridge's page leads with, in either direction, from both sides unrounded: what arrives, or what was sent
 * while nothing says what arrives. `sent` is there only when a fee made the two differ, for the line under it.
 */
export const crossingAmounts = (sent: DepositSide, arriving?: DepositSide): { shown: string; sent?: string } => {
  const format = (kind: 'typed' | 'receives' | 'pays') => formatMoneyAmount(sent.amount, kind, sent.symbol);
  const typed: DepositSide = { amount: format('typed'), symbol: sent.symbol };
  if (arriving === undefined) return { shown: sideText(typed) };
  // A credited amount is rounded down, so the sent one is compared in both of its forms.
  const tookFee =
    sent.amount !== undefined &&
    !sameAmount(arriving.amount, typed.amount) &&
    !sameAmount(arriving.amount, format('receives'));
  if (!tookFee) return { shown: sideText(arriving) };
  return {
    // A quote has every digit its token has. It is rounded as the credited amount will be, so it does not change then.
    shown: sideText({ ...arriving, amount: formatMoneyAmount(arriving.amount, 'receives', arriving.symbol) }),
    sent: sideText({ amount: format('pays'), symbol: sent.symbol })
  };
};

/** The hero of a bridge in either direction, the same on its success page and its Activity page. */
export interface DepositHero {
  visual: ReactNode;
  eyebrow: string;
  amount: string;
  caption: ReactNode;
}

interface DepositCaptionProps {
  network: string;
  /** What was sent for the deposit, or what its address waits for. Left out, the caption names the network alone. */
  sent?: string;
  waiting?: boolean;
  /** Which way it crossed: from the network into Miden, or out of Miden to it. */
  direction?: 'from' | 'to';
}

/** The line under a bridge's amount: "You sent 10 USDC from Ethereum", or "from Ethereum". */
export const DepositCaption: FC<DepositCaptionProps> = ({ network, sent, waiting = false, direction = 'from' }) => {
  const { t } = useTranslation();
  const sentKey = direction === 'to' ? 'bridgeYouSentTo' : 'depositYouSentFrom';
  return (
    <span className="block text-body font-semibold text-muted">
      {sent === undefined ? (
        t(direction === 'to' ? 'bridgedToNetwork' : 'crossChainFromNetwork', { network })
      ) : (
        <Trans
          i18nKey={waiting ? 'depositSendFrom' : sentKey}
          values={{ amount: sent, network }}
          components={{ b: <b className="font-extrabold text-ink" /> }}
        />
      )}
    </span>
  );
};
