import React from 'react';

import { useTranslation } from 'react-i18next';

import { DetailRow } from 'components/ui/DetailCard';
import { Notice } from 'components/ui/Notice';
import { TokenAmount } from 'components/ui/TokenAmount';
import type { TransferQuote } from 'lib/bridge/core/quote';
import { isMobile } from 'lib/platform';
import { useWalletStore } from 'lib/store';
import { usdcxDestinations } from 'lib/usdcx/constant';
import { WalletType } from 'screens/onboarding/types';

/** Only the vault can distinguish a device-protected key from a software key. */
export function SepoliaGuardianNotice() {
  const { t } = useTranslation();
  const guardian = useWalletStore(state => state.currentAccount?.type === WalletType.Guardian);
  if (!guardian || !isMobile()) return null;

  return <Notice tone="warning">{t('usdcxSepoliaGuardianNotice')}</Notice>;
}

/** A USDCx burn's destination chain and its amount in USDCx base units. */
export interface UsdcxPayoutTarget {
  chainId: number;
  amount: bigint;
  minimum?: bigint;
  feeIssue?: 'usdcxBurnFeeMeasuring' | 'usdcxBurnFeeUnavailable' | 'insufficientFeeAsset';
}

/** Before review, Circle's fee is variable. A validated quote discloses both terms of the estimate. */
export const UsdcxPayoutRows: React.FC<{ chainId: number; quote?: TransferQuote; loading?: boolean }> = ({
  chainId,
  quote,
  loading
}) => {
  const { t } = useTranslation();
  if (!usdcxDestinations().has(chainId)) return null;
  if (quote?.kind === 'withdrawal' && quote.fee !== undefined) {
    return (
      <>
        <DetailRow label={t('usdcxEstimatedCircleFee')} data-testid="usdcx-payout-fee">
          <TokenAmount amount={quote.fee} symbol="USDC" formatting="exact" />
        </DetailRow>
        <DetailRow label={t('commandBridgeReceiveEstimate')} data-testid="usdcx-payout-net">
          <TokenAmount amount={quote.received} symbol="USDC" formatting="exact" />
        </DetailRow>
      </>
    );
  }

  return (
    <DetailRow label={t('usdcxCircleFee')} data-testid="usdcx-payout-fee">
      {loading ? <span role="status">{t('loading')}</span> : t('usdcxPayoutFeeVaries')}
    </DetailRow>
  );
};
