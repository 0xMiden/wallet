import React, { useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { HomeGroupPaneBody } from 'app/layouts/HomeGroupPane';
import { TokenLogo } from 'components/TokenLogo';
import { Button } from 'components/ui/Button';
import { SlideToConfirm } from 'components/ui/SlideToConfirm';
import { isMobile } from 'lib/platform';
import { cn } from 'lib/ui/util';

import {
  DepositAmount,
  depositAmountText,
  DepositFactCard,
  DepositFactRow,
  DepositFeeValue,
  DepositNotice,
  useUsdEstimateText
} from './parts';
import * as s from './styles';
import type {
  DepositAmountValue,
  DepositFee,
  DepositLayout,
  DepositNetworkDisplay,
  DepositTokenDisplay
} from './types';

/** The review warns when the bridge fee is more than this share of the deposit. */
export const HIGH_FEE_SHARE = 0.05;

export interface DepositReviewViewProps {
  /** `extension` takes the popup's tighter top space. Defaults to `mobile`. */
  layout?: DepositLayout;
  /** What arrives in the wallet, in `receivedToken` units. */
  received: DepositAmountValue;
  receivedUsd?: number;
  /**
   * The lowest amount that arrives, in `receivedToken` units. When it is set, `received` is an estimate: the headline
   * reads "≈" and this amount has its own row.
   */
  receivedMinimum?: DepositAmountValue;
  receivedToken: DepositTokenDisplay;
  /** What the user sends, in `sourceToken` units. */
  amount: DepositAmountValue;
  sourceToken: DepositTokenDisplay;
  network: DepositNetworkDisplay;
  bridgeFee: DepositFee;
  routeName: string;
  /** The route's arrival time, already translated. */
  arrivesIn: string;
  /** Who pays the network gas, already translated (the mock-up's `fees().gas`). Defaults to "Paid by Bread". */
  networkGas?: string;
  /**
   * The relay fee, when the relayer takes its gas out of the deposit. The gas row then reads "Relay fee" with this
   * value, in the source token, in the place of `networkGas`.
   */
  relayFee?: DepositFee;
  relayFeeLabel?: string;
  relayFeeEstimate?: DepositFee;
  /** Every fee as a share of the deposit (0.08 = 8%). Above 0.05 the review warns. */
  feeShare?: number;
  /** A notice under the fee card, such as a failed slide. */
  notice?: React.ReactNode;
  /** The user slid the control to the end, or confirmed it from the keyboard. */
  onConfirm: () => void;
  /** Blocks the slide, for example while the quote refreshes. */
  confirmDisabled?: boolean;
  /** A new value puts the slide back at the start. */
  confirmResetKey?: string | number;
}

/**
 * The deposit review (mock-up `viewReview`): "You receive" as the headline, the line "You send X
 * from <network>", the high-fee warning, the fee card, and the control that shows the deposit
 * address (a slide on mobile, a primary button on Chrome/desktop). The caller draws the page header
 * ("Review deposit", with a close) above it.
 */
export const DepositReviewView: React.FC<DepositReviewViewProps> = ({
  layout = 'mobile',
  received,
  receivedUsd,
  receivedMinimum,
  receivedToken,
  amount,
  sourceToken,
  network,
  bridgeFee,
  routeName,
  arrivesIn,
  networkGas,
  relayFee,
  relayFeeLabel,
  relayFeeEstimate,
  feeShare,
  notice,
  onConfirm,
  confirmDisabled = false,
  confirmResetKey
}) => {
  const { t } = useTranslation();
  const mobile = isMobile();
  const confirmedRef = useRef(false);
  const [confirmed, setConfirmed] = useState(false);

  useEffect(() => {
    confirmedRef.current = false;
    setConfirmed(false);
  }, [confirmResetKey]);

  const handleConfirmClick = () => {
    if (confirmDisabled || confirmedRef.current) return;
    confirmedRef.current = true;
    setConfirmed(true);
    onConfirm();
  };

  const usdText = useUsdEstimateText(receivedUsd);
  const highFee = feeShare !== undefined && feeShare > HIGH_FEE_SHARE;

  const sendText = `${depositAmountText(amount, 'exact')} ${sourceToken.symbol}`;
  return (
    <HomeGroupPaneBody
      top="header"
      footer={
        mobile ? (
          <SlideToConfirm
            label={t('depositFlowSlideToShowAddress')}
            accent="send"
            onConfirm={onConfirm}
            disabled={confirmDisabled}
            resetKey={confirmResetKey}
            data-testid="deposit-review-slide"
          />
        ) : (
          <Button
            title={t('depositFlowShowAddress')}
            accent="send"
            onClick={handleConfirmClick}
            disabled={confirmDisabled || confirmed}
            isLoading={confirmed}
            className={cn('w-full max-w-none', !confirmed && 'disabled:bg-accent-send disabled:opacity-40')}
            data-testid="deposit-review-confirm"
          />
        )
      }
    >
      <div className={cn(s.BASE, s.BODY_STACK, s.TOP_AFTER_HEADER.body[layout])}>
        <div className={s.HERO_A} data-testid="deposit-review-hero">
          <TokenLogo faucetId={receivedToken.logoFaucetId} size="2xl" />
          <span className={s.HERO_A_LABEL}>{t('depositFlowYouReceive')}</span>
          <DepositAmount
            value={received}
            symbol={receivedToken.symbol}
            rounding="down"
            estimated={receivedMinimum !== undefined}
            className={s.HERO_A_AMOUNT}
            data-testid="deposit-review-received"
          />
          {usdText && <span className={s.HERO_A_USD}>{usdText}</span>}
        </div>
        {highFee && (
          <DepositNotice
            kind="big"
            title={t('depositFlowHighFeeTitle', { percent: String(Math.round(feeShare * 100)) })}
            data-testid="deposit-review-high-fee"
          >
            {t('depositFlowHighFeeBody')}
          </DepositNotice>
        )}
        <DepositFactCard data-testid="deposit-review-facts">
          {receivedMinimum !== undefined && (
            <DepositFactRow
              label={t('oneClickMinimumReceived')}
              token={{ faucetId: receivedToken.logoFaucetId }}
              data-testid="deposit-review-received-minimum"
            >
              <DepositAmount value={receivedMinimum} symbol={receivedToken.symbol} rounding="down" />
            </DepositFactRow>
          )}
          <DepositFactRow
            label={t('depositFlowYouSend')}
            token={{ faucetId: sourceToken.logoFaucetId }}
            data-testid="deposit-review-send"
          >
            {sendText}
          </DepositFactRow>
          <DepositFactRow label={t('from')} data-testid="deposit-review-from">
            {network.name}
          </DepositFactRow>
          <DepositFactRow
            label={t('depositFlowBridgeFee')}
            token={bridgeFee.kind === 'amount' ? { faucetId: sourceToken.logoFaucetId } : undefined}
            data-testid="deposit-review-fee"
          >
            <DepositFeeValue fee={bridgeFee} symbol={sourceToken.symbol} />
          </DepositFactRow>
          {relayFeeEstimate !== undefined && (
            <DepositFactRow
              label={t('depositFlowRelayFeeEstimate')}
              token={relayFeeEstimate.kind === 'amount' ? { faucetId: sourceToken.logoFaucetId } : undefined}
              data-testid="deposit-review-relay-fee-estimate"
            >
              <DepositFeeValue fee={relayFeeEstimate} symbol={sourceToken.symbol} />
            </DepositFactRow>
          )}
          {relayFee === undefined ? (
            <DepositFactRow label={t('depositFlowNetworkGas')}>
              {networkGas ?? t('depositFlowPaidByBread')}
            </DepositFactRow>
          ) : (
            <DepositFactRow
              label={relayFeeLabel ?? t('depositFlowRelayFee')}
              token={relayFee.kind === 'amount' ? { faucetId: sourceToken.logoFaucetId } : undefined}
              data-testid="deposit-review-relay-fee"
            >
              <DepositFeeValue fee={relayFee} symbol={sourceToken.symbol} />
            </DepositFactRow>
          )}
          <DepositFactRow label={t('route')}>{routeName}</DepositFactRow>
          <DepositFactRow label={t('time')}>{arrivesIn}</DepositFactRow>
        </DepositFactCard>
        {notice}
      </div>
    </HomeGroupPaneBody>
  );
};
