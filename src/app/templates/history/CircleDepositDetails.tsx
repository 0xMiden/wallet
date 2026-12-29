import React, { FC, ReactNode, useState } from 'react';

import { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { DetailDisclosure, DetailRow } from 'components/ui/DetailCard';
import type { Status } from 'components/ui/StatusBadge';

import { BridgeTokenLogo } from './BridgeHero';
import { DepositCaption, type DepositHero } from './DepositHero';
import { DetailSection } from './DetailSection';
import { HashValue } from './NearIntentsSendDetails';
import { formatDate, formatMoneyAmount } from './transactionUtils';

/** One side of a deposit, formatted. A token of no known scale is named without its amount. */
export interface DepositSide {
  amount?: string;
  symbol: string;
}

const sideText = ({ amount, symbol }: DepositSide): string => (amount ? `${amount} ${symbol}` : symbol);

interface CircleDepositHeroInput {
  /** The status of its badge (`bridgeBadgeStatusOf`). */
  status: Status;
  faucetId: string | undefined;
  /** What was typed and sent, unrounded, with the source token's symbol and its display label. */
  sent: { amount: string | undefined; symbol: string; label: string };
  /** What arrives on Miden, once the wallet knows it. */
  received?: DepositSide;
  /** The chain the money came from, when the row names one. */
  network?: string;
}

/**
 * The hero of a USDCx deposit through Circle, on its success page and its Activity page: the USDCx that arrives. Circle
 * mints what was sent, so the line under it names what was sent only when a fee made the two differ. It says "You
 * deposited" only once it is in the wallet, and one that brought nothing shows what it was for.
 */
export const circleDepositHero = (
  t: TFunction,
  { status, faucetId, sent, received, network }: CircleDepositHeroInput
): DepositHero => {
  // On its way, or on Miden with its claim still to run. Any other state has nothing on Miden to show.
  const arrives = status === 'completed' || status === 'pending' || status === 'depositClaimFailed';
  const format = (kind: 'typed' | 'receives' | 'pays') => formatMoneyAmount(sent.amount, kind, sent.symbol);
  const shown = arrives && received ? received : { amount: format('typed'), symbol: sent.label };
  // A credited amount is rounded down, so the sent one is compared in both of its forms.
  const sameAmount = shown.amount === format('typed') || shown.amount === format('receives');

  return {
    visual: <BridgeTokenLogo faucetId={faucetId} mark={status === 'failed' ? 'failed' : 'receive'} />,
    eyebrow: t(status === 'completed' ? 'youDeposited' : 'nearIntentsDepositTitle'),
    amount: sideText(shown),
    caption: network && (
      <DepositCaption
        network={network}
        sent={sameAmount ? undefined : sideText({ amount: format('pays'), symbol: sent.label })}
      />
    )
  };
};

interface CircleDepositDetailsProps {
  status: ReactNode;
  timestamp: number | undefined;
  network?: string;
  /** The account that paid on the source chain. */
  from?: string;
  fromHref?: string;
  /** The transaction on the source chain, once it is sent. */
  txHash?: string;
  txHref?: string;
  /** The rows only its Activity page has, folded. The success page folds nothing. */
  more?: ReactNode;
}

/** The rows of a USDCx deposit through Circle, in the same order on its success page and its Activity page. */
export const CircleDepositDetails: FC<CircleDepositDetailsProps> = ({
  status,
  timestamp,
  network,
  from,
  fromHref,
  txHash,
  txHref,
  more
}) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  return (
    <DetailSection title={t('transferDetails')}>
      <DetailRow label={t('status')}>{status}</DetailRow>
      {timestamp !== undefined && <DetailRow label={t('date')}>{formatDate(timestamp)}</DetailRow>}
      {network && <DetailRow label={t('oneClickOriginNetwork')}>{network}</DetailRow>}
      {from && (
        <DetailRow label={t('from')}>
          <HashValue hash={from} href={fromHref} />
        </DetailRow>
      )}
      <DetailRow label={t('route')}>{`${t('usdcxRouteName')} · ${t('bridgeRouteViaCircle')}`}</DetailRow>
      {txHash && (
        <DetailRow label={t('txIdLabel')}>
          <HashValue hash={txHash} href={txHref} />
        </DetailRow>
      )}
      {more !== undefined && (
        <DetailDisclosure
          title={t('moreDetails')}
          summaryPlacement="end"
          open={open}
          onOpenChange={setOpen}
          data-testid="history-more-details"
        >
          {more}
        </DetailDisclosure>
      )}
    </DetailSection>
  );
};
