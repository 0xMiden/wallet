import React, { FC, ReactNode } from 'react';

import { Trans, useTranslation } from 'react-i18next';

/** The hero of a deposit, the same on its success page and its Activity page. */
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
}

/** The line under a deposit's amount: "You sent 10 USDC from Ethereum", or "from Ethereum". */
export const DepositCaption: FC<DepositCaptionProps> = ({ network, sent, waiting = false }) => {
  const { t } = useTranslation();
  return (
    <span className="block text-body font-semibold text-muted">
      {sent === undefined ? (
        t('crossChainFromNetwork', { network })
      ) : (
        <Trans
          i18nKey={waiting ? 'depositSendFrom' : 'depositYouSentFrom'}
          values={{ amount: sent, network }}
          components={{ b: <b className="font-extrabold text-ink" /> }}
        />
      )}
    </span>
  );
};
