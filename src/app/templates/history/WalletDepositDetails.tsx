import React, { FC, ReactNode, useState } from 'react';

import { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { DetailDisclosure, DetailRow } from 'components/ui/DetailCard';
import type { Status } from 'components/ui/StatusBadge';
import type { IBridgeProvider } from 'lib/miden/db/types';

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

/** The route a deposit from a connected wallet took, as its Route row names it. */
export const walletDepositRoute = (t: TFunction, provider: IBridgeProvider | undefined): string => {
  switch (provider) {
    case 'usdcx':
      return `${t('usdcxRouteName')} · ${t('bridgeRouteViaCircle')}`;
    case 'epoch':
      return `${t('fast')} · ${t('bridgeRouteViaEpoch')}`;
    default:
      return `${t('slow')} · ${t('bridgeRouteViaAgglayer')}`;
  }
};

interface WalletDepositHeroInput {
  /** The status of its badge (`bridgeBadgeStatusOf`). */
  status: Status;
  /** What it brought is in the wallet. */
  arrived: boolean;
  faucetId: string | undefined;
  /** What was sent, unrounded, with the source token's symbol. */
  sent: DepositSide;
  /** What arrives on Miden, once the wallet knows it. */
  received?: DepositSide;
  /** The chain the money came from, when the row names one. */
  network?: string;
}

/**
 * The hero of a deposit from a connected wallet, on its success page and its Activity page: what arrives on Miden. The
 * line under it names what was sent when a fee made the two differ. It says "You deposited" only once it is in the
 * wallet, and one that brought nothing shows what it was for.
 */
export const walletDepositHero = (
  t: TFunction,
  { status, arrived, faucetId, sent, received, network }: WalletDepositHeroInput
): DepositHero => {
  // On its way, or on Miden with its claim still to run. Any other state has nothing on Miden to show.
  const arrives = arrived || status === 'pending' || status === 'confirmed' || status === 'depositClaimFailed';
  const format = (kind: 'typed' | 'receives' | 'pays') => formatMoneyAmount(sent.amount, kind, sent.symbol);
  const typed: DepositSide = { amount: format('typed'), symbol: sent.symbol };
  const arriving = arrives ? received : undefined;
  // A credited amount is rounded down, so the sent one is compared in both of its forms.
  const tookFee =
    arriving !== undefined &&
    sent.amount !== undefined &&
    arriving.amount !== typed.amount &&
    arriving.amount !== format('receives');
  // A quote has every digit its token has. It is rounded as the credited amount will be, so it does not change then.
  const shown = tookFee
    ? { ...arriving, amount: formatMoneyAmount(arriving.amount, 'receives', arriving.symbol) }
    : (arriving ?? typed);

  return {
    visual: <BridgeTokenLogo faucetId={faucetId} mark={status === 'failed' ? 'failed' : 'receive'} />,
    eyebrow: t(arrived ? 'youDeposited' : 'nearIntentsDepositTitle'),
    amount: sideText(shown),
    caption: network && (
      <DepositCaption
        network={network}
        sent={tookFee ? sideText({ amount: format('pays'), symbol: sent.symbol }) : undefined}
      />
    )
  };
};

interface WalletDepositDetailsProps {
  status: ReactNode;
  timestamp: number | undefined;
  network?: string;
  /** The account that paid on the source chain. */
  from?: string;
  fromHref?: string;
  provider: IBridgeProvider | undefined;
  /** The transaction on the source chain, once it is sent. */
  txHash?: string;
  txHref?: string;
  /** The rows only its Activity page has, folded. The success page folds nothing. */
  more?: ReactNode;
}

/** The rows of a deposit from a connected wallet, in the same order on its success page and its Activity page. */
export const WalletDepositDetails: FC<WalletDepositDetailsProps> = ({
  status,
  timestamp,
  network,
  from,
  fromHref,
  provider,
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
      <DetailRow label={t('route')}>{walletDepositRoute(t, provider)}</DetailRow>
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
