import React, { useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { DetailRow } from 'components/ui/DetailCard';
import { Notice } from 'components/ui/Notice';
import { Pill } from 'components/ui/Pill';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import { crowdAt, isRoundBridgeAmount, rounderBridgeAmounts } from 'lib/private-bridge/privacy';
import type { PrivateBridgeCrowdPoint } from 'lib/remote-config/schema';
import { USDCX_DECIMALS } from 'lib/usdcx/protocol';

import { WhoCanSeeSheet } from './InfoSheets';
import { arrivalWindowText, crowdText, hoursText, quietText } from './words';

export interface PrivateBridgeReviewRowsProps {
  crowd: readonly PrivateBridgeCrowdPoint[];
  hours: number;
  /** The earliest and the latest arrival, in ms, with the random wait and the time of the bridge in them. */
  arrival: { from: number; to: number };
  now: number;
  networkName: string;
  /** Goes back to the wait step. */
  onChangeWait: () => void;
  /** The rows of the page for the recipient and the costs. */
  children?: React.ReactNode;
}

/** The rows that a private bridge adds to the review. They go into the `DetailCard` of the page. */
export const PrivateBridgeReviewRows: React.FC<PrivateBridgeReviewRowsProps> = ({
  crowd,
  hours,
  arrival,
  now,
  networkName,
  onChangeWait,
  children
}) => {
  const { t } = useTranslation();
  const [sheetOpen, setSheetOpen] = useState(false);
  const { typical, quiet } = crowdAt(crowd, hours);
  return (
    <>
      <DetailRow
        label={t('privateBridgeArrivesLabel')}
        sub={t('privateBridgeRandomWait', { wait: hoursText(t, hours) })}
        onClick={onChangeWait}
        data-testid="private-bridge-review-arrival"
      >
        <span className="block first-letter:uppercase">{arrivalWindowText(t, arrival.from, arrival.to, now)}</span>
      </DetailRow>
      <DetailRow
        label={t('privateBridgeYourCrowd')}
        sub={quietText(t, quiet)}
        data-testid="private-bridge-review-crowd"
      >
        {crowdText(t, typical)}
      </DetailRow>
      {children}
      <DetailRow
        label={t('privateBridgeWhoCanSee')}
        onClick={() => setSheetOpen(true)}
        aria-haspopup="dialog"
        className="*:data-[slot=label]:font-bold *:data-[slot=label]:text-ink"
        data-testid="private-bridge-who"
      >
        {null}
      </DetailRow>
      <WhoCanSeeSheet open={sheetOpen} onOpenChange={setSheetOpen} networkName={networkName} />
    </>
  );
};

export interface RoundAmountNoticeProps {
  /** USDCx base units. */
  amount: bigint;
  networkName: string;
  onUse: (amount: bigint) => void;
  className?: string;
}

const amountText = (amount: bigint) =>
  formatAmountDisplay(amount, { decimals: USDCX_DECIMALS, formatting: 'exact', trimTrailingZeros: true });

/** An amount such as 1,283.47 is easy to recognize on the other chain, so the page offers rounder ones. */
export const RoundAmountNotice: React.FC<RoundAmountNoticeProps> = ({ amount, networkName, onUse, className }) => {
  const { t } = useTranslation();
  const [used, setUsed] = useState(false);
  const rounder = rounderBridgeAmounts(amount);
  const [nearest] = rounder;

  if (used && (isRoundBridgeAmount(amount) || nearest === undefined)) {
    return (
      <Notice
        tone="positive"
        role="status"
        icon={<Icon name={IconName.Checkmark} size="xs" fill="currentColor" />}
        title={t('privateBridgeRoundAmount')}
        className={className}
        data-testid="private-bridge-round-done"
      />
    );
  }
  if (nearest === undefined || isRoundBridgeAmount(amount)) return null;
  return (
    <Notice
      tone="caution"
      icon={<Icon name={IconName.InformationFill} size="xs" fill="currentColor" />}
      title={t('privateBridgeRounderTitle', { round: amountText(nearest), amount: amountText(amount) })}
      className={className}
      data-testid="private-bridge-round"
    >
      {t('privateBridgeRounderBody', { network: networkName })}
      <span className="mt-2.5 flex flex-wrap gap-2">
        {rounder.map(value => (
          <Pill
            key={value.toString()}
            size="md"
            tone="page"
            onClick={() => {
              setUsed(true);
              onUse(value);
            }}
          >
            {t('privateBridgeUseAmount', { amount: amountText(value) })}
          </Pill>
        ))}
      </span>
    </Notice>
  );
};

/** The line above the last button of the review. */
export const CancelNote: React.FC = () => {
  const { t } = useTranslation();
  return <p className="mb-2 text-center text-body-sm text-balance text-muted">{t('privateBridgeCancelUntil')}</p>;
};
