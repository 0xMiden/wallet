import React, { useId, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Button, ButtonVariant } from 'components/Button';
import { FlowLayout } from 'components/flow/FlowLayout';
import { AlertSheet } from 'components/ui/AlertSheet';
import { DetailCard, DetailRow } from 'components/ui/DetailCard';
import { Hero } from 'components/ui/Hero';
import { ListGroup } from 'components/ui/ListGroup';
import { ListRow } from 'components/ui/ListRow';
import { TokenAmount } from 'components/ui/TokenAmount';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import { crowdAt } from 'lib/private-bridge/privacy';
import type { PrivateBridgeCrowdPoint } from 'lib/remote-config/schema';
import { USDCX_DECIMALS } from 'lib/usdcx/protocol';
import { TransactionHeroIcon } from 'screens/generating-transaction/components';
import { TransactionSuccessLayout } from 'screens/generating-transaction/success/TransactionSuccessLayout';
import { truncateAddress } from 'utils/string';

import { clamp } from './bread';
import { StillRack } from './BreadRack';
import { crowdLine, lineAt, pathOf, useSize } from './crowd-line';
import { LoafDisc } from './Loaf';
import { arrivalText, crowdText, HOUR_MS, hoursText, timeParts } from './words';

interface BridgeProps {
  crowd: readonly PrivateBridgeCrowdPoint[];
  /** USDCx base units that left the account. */
  amount: bigint;
  networkName: string;
}

const usdcx = (amount: bigint) => (
  <TokenAmount amount={amount} decimals={USDCX_DECIMALS} symbol="USDCx" formatting="exact" trimTrailingZeros />
);
const usdcxText = (amount: bigint) =>
  `${formatAmountDisplay(amount, { decimals: USDCX_DECIMALS, formatting: 'exact', trimTrailingZeros: true })} USDCx`;

export interface PrivateBridgeWaitingProps extends BridgeProps {
  recipient: string;
  startedAt: number;
  /** The time of the release, with the random wait in it. */
  releaseAt: number;
  now: number;
  /** Absent when the bridge can no longer be cancelled. */
  onCancel?: () => void;
  /** The money is on its way back: the cancel action waits. */
  cancelling?: boolean;
  /** Why the last cancel did nothing. */
  notice?: React.ReactNode;
  onClose: () => void;
}

/** The money waits. The rack shows the crowd that is there now, and it fills while the time goes by. */
export const PrivateBridgeWaiting: React.FC<PrivateBridgeWaitingProps> = ({
  crowd,
  amount,
  networkName,
  recipient,
  startedAt,
  releaseAt,
  now,
  onCancel,
  cancelling = false,
  notice,
  onClose
}) => {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const sending = now >= releaseAt;
  const wait = (releaseAt - startedAt) / HOUR_MS;
  const waited = clamp((now - startedAt) / HOUR_MS, 0, wait);
  const crowdNow = crowdAt(crowd, waited);
  const canCancel = onCancel !== undefined && !sending;
  return (
    <FlowLayout
      title={t('privateBridgeTitle')}
      onClose={onClose}
      focusTitleOnMount
      footer={
        <>
          {notice}
          <Button
            title={t('done')}
            variant={ButtonVariant.Primary}
            accent="send"
            onClick={onClose}
            className="w-full max-w-none"
          />
        </>
      }
    >
      <StillRack crowd={crowdNow} tag={t('you')} />
      <div className="mt-2 text-center [@media(min-height:700px)]:mt-4" data-testid="private-bridge-clock">
        <p className="text-hero-value text-ink tabular-nums [@media(min-height:700px)]:text-display">
          {sending
            ? t('privateBridgeSending')
            : timeParts(t, releaseAt - now).map(({ value, unit }) => (
                <span key={unit} className="mx-1">
                  {value}
                  <small className="ml-1 text-title-page">{unit}</small>
                </span>
              ))}
        </p>
        <p aria-live="polite" className="text-body-sm text-muted">
          {sending
            ? t('privateBridgeOnItsWay', { network: networkName })
            : t('privateBridgeArrives', { arrival: arrivalText(t, releaseAt, now) })}
        </p>
      </div>
      <WaitProgress crowd={crowd} wait={wait} waited={waited} />
      <DetailCard surface="fill" className="mt-2 grid grid-cols-2 divide-x divide-y-0 [@media(min-height:700px)]:mt-3">
        <Fact label={t('privateBridgeCrowdNow')}>{crowdText(t, crowdNow.typical)}</Fact>
        <Fact label={t('privateBridgeCrowdAtRelease')}>{crowdText(t, crowdAt(crowd, wait).typical)}</Fact>
      </DetailCard>
      <p className="mt-2 px-4 text-center text-body-sm text-balance text-muted [@media(min-height:700px)]:mt-3">
        {t('privateBridgeWaitingFor', {
          amount: usdcxText(amount),
          address: truncateAddress(recipient, true, 6, 4, 4),
          network: networkName
        })}
      </p>
      {canCancel && (
        <div className="mt-2 w-full [@media(min-height:700px)]:mt-3">
          <ListGroup>
            <ListRow
              title={<span className="text-negative-ink">{t('privateBridgeCancel')}</span>}
              chevron
              onClick={() => setConfirming(true)}
              data-testid="private-bridge-cancel"
            />
          </ListGroup>
        </div>
      )}
      <AlertSheet
        open={confirming && canCancel}
        title={t('privateBridgeCancelTitle')}
        actionLabel={t('privateBridgeTakeBack')}
        actionVariant={ButtonVariant.Destructive}
        onAction={() => {
          setConfirming(false);
          if (!cancelling) onCancel?.();
        }}
        onCancel={() => setConfirming(false)}
        cancelLabel={t('privateBridgeKeepWaiting')}
        actionTestId="private-bridge-cancel-confirm"
        screenKey="private-bridge-cancel"
      >
        {t('privateBridgeCancelBody', { amount: usdcxText(amount), network: networkName })}
      </AlertSheet>
    </FlowLayout>
  );
};

const Fact: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="px-4 py-2.5">
    <p className="text-caption text-muted">{label}</p>
    <p className="text-title-section text-ink tabular-nums">{children}</p>
  </div>
);

/** The line of the wait chart, from the start to the release, with a mark at this moment. */
const WaitProgress: React.FC<{ crowd: readonly PrivateBridgeCrowdPoint[]; wait: number; waited: number }> = ({
  crowd,
  wait,
  waited
}) => {
  const { t } = useTranslation();
  const clip = useId();
  const { ref, w, h } = useSize<HTMLDivElement>();
  const full = crowdLine(crowd);
  const last = { hours: wait, typical: lineAt(full, wait, 'typical'), quiet: lineAt(full, wait, 'quiet') };
  const line = [...full.filter(point => point.hours < wait), last];
  const x = (hours: number) => 4 + (hours / Math.max(1, wait)) * (w - 8);
  const y = (count: number) => h - 20 - (count / Math.max(1, last.typical * 1.08)) * (h - 28);
  const path = pathOf(line, 'typical', x, y);
  const layer = (done: boolean) => (
    <g className={done ? undefined : 'opacity-40'}>
      <path
        d={`${path}L${x(wait)} ${y(0)}L${x(0)} ${y(0)}Z`}
        className={done ? 'fill-accent-send opacity-40' : 'fill-accent-send opacity-20'}
      />
      <path d={path} fill="none" strokeWidth={3} strokeLinecap="round" className="stroke-accent-send" />
    </g>
  );
  const textClass = 'fill-muted text-[12px] font-semibold';
  return (
    <div
      ref={ref}
      aria-hidden="true"
      className="mt-1.5 h-14 w-full [@media(min-height:700px)]:mt-3.5 [@media(min-height:700px)]:h-[84px]"
    >
      {w > 0 && (
        <svg className="h-full w-full overflow-visible">
          <defs>
            <clipPath id={clip}>
              <rect x={0} y={-9} width={x(waited)} height={h + 9} />
            </clipPath>
          </defs>
          {layer(false)}
          <g clipPath={`url(#${clip})`}>{layer(true)}</g>
          <circle
            cx={x(waited)}
            cy={y(lineAt(line, waited, 'typical'))}
            r={8}
            strokeWidth={3}
            className="fill-card-orange stroke-page"
          />
          <text x={4} y={h - 3} className={textClass}>
            {t('privateBridgeSent')}
          </text>
          <text x={w - 4} y={h - 3} textAnchor="end" className={textClass}>
            {t('privateBridgeReleased')}
          </text>
        </svg>
      )}
    </div>
  );
};

export interface PrivateBridgeArrivedProps extends Pick<BridgeProps, 'crowd' | 'networkName'> {
  /** The amount of the burn. Circle takes its fee from it and does not report what arrived. */
  sent: React.ReactNode;
  recipient: string;
  /** How long the money waited, in ms. */
  waitedMs: number;
  onClose: () => void;
}

/** The money is there. The user's loaf takes the colour of the others. */
export const PrivateBridgeArrived: React.FC<PrivateBridgeArrivedProps> = ({
  crowd,
  networkName,
  sent,
  recipient,
  waitedMs,
  onClose
}) => {
  const { t } = useTranslation();
  const hours = waitedMs / HOUR_MS;
  const { typical, quiet } = crowdAt(crowd, hours);
  return (
    <Outcome
      testId="private-bridge-arrived"
      headerTitle={t('done')}
      title={t('privateBridgeArrivedTitle', { network: networkName })}
      body={typical > 1 ? t('privateBridgeArrivedBody', { people: typical }) : t('privateBridgeArrivedAlone')}
      rack={<StillRack crowd={{ typical, quiet }} ending="blend" />}
      icon={<TransactionHeroIcon state="success" />}
      onClose={onClose}
    >
      <DetailRow label={t('sent')} sub={t('privateBridgeCircleTookFee')}>
        {sent}
      </DetailRow>
      <DetailRow label={t('to')}>{truncateAddress(recipient, true, 6, 4, 4)}</DetailRow>
      <DetailRow label={t('privateBridgeWaited')}>{hoursText(t, Math.max(1, Math.round(hours)))}</DetailRow>
    </Outcome>
  );
};

export interface PrivateBridgeReturnedProps extends BridgeProps {
  /** The account that has the money again. */
  accountName: string;
  /** How long the money waited before the user took it back, in ms. */
  waitedMs: number;
  onClose: () => void;
}

/** The user took the money back. Their loaf leaves the rack. */
export const PrivateBridgeReturned: React.FC<PrivateBridgeReturnedProps> = ({
  crowd,
  amount,
  networkName,
  accountName,
  waitedMs,
  onClose
}) => {
  const { t } = useTranslation();
  return (
    <Outcome
      testId="private-bridge-returned"
      headerTitle={t('cancelled')}
      title={t('privateBridgeReturnedTitle')}
      body={t('privateBridgeReturnedBody', { network: networkName })}
      rack={<StillRack crowd={crowdAt(crowd, waitedMs / HOUR_MS)} ending="leave" />}
      icon={
        <span className="flex size-16 items-center justify-center rounded-full bg-accent-send text-accent-send-on">
          <svg viewBox="0 0 44 44" aria-hidden="true" className="size-[30px]">
            <path
              d="M20 12l-9 9 9 9M12 21h14a7 7 0 0 1 0 14"
              fill="none"
              stroke="currentColor"
              strokeWidth={5}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      }
      onClose={onClose}
    >
      <DetailRow label={t('privateBridgeReturned')}>{usdcx(amount)}</DetailRow>
      <DetailRow label={t('to')}>{accountName}</DetailRow>
    </Outcome>
  );
};

interface OutcomeProps {
  testId: string;
  headerTitle: string;
  title: string;
  body: string;
  rack: React.ReactNode;
  icon: React.ReactNode;
  children: React.ReactNode;
  onClose: () => void;
}

const Outcome: React.FC<OutcomeProps> = ({ testId, headerTitle, title, body, rack, icon, children, onClose }) => {
  const { t } = useTranslation();
  return (
    <TransactionSuccessLayout
      testId={testId}
      headerTitle={headerTitle}
      title={title}
      hero={
        <div className="flex w-full flex-col items-center gap-5">
          {rack}
          {icon}
        </div>
      }
      accent="send"
      primaryAction={{ label: t('done'), onClick: onClose }}
      onClose={onClose}
    >
      <p className="mt-1 text-center text-body text-balance text-muted">{body}</p>
      <DetailCard surface="fill" className="mt-4 w-full">
        {children}
      </DetailCard>
    </TransactionSuccessLayout>
  );
};

export interface PrivateBridgeFailedProps extends BridgeProps {
  waitedMs: number;
  /** Takes the money back to the account. */
  onTakeBack: () => void;
  takingBack?: boolean;
  /** Why the last take-back did not work. */
  notice?: React.ReactNode;
  onClose: () => void;
}

/** The release failed. The note is still there, so the page has one action: take the money back. */
export const PrivateBridgeFailed: React.FC<PrivateBridgeFailedProps> = ({
  crowd,
  amount,
  networkName,
  waitedMs,
  onTakeBack,
  takingBack = false,
  notice,
  onClose
}) => {
  const { t } = useTranslation();
  return (
    <FlowLayout
      title={t('privateBridgeTitle')}
      onClose={onClose}
      focusTitleOnMount
      footer={
        <>
          {notice}
          <Button
            title={t('privateBridgeTakeBack')}
            variant={ButtonVariant.Primary}
            accent="send"
            isLoading={takingBack}
            disabled={takingBack}
            onClick={onTakeBack}
            className="w-full max-w-none"
            data-testid="private-bridge-take-back"
          />
        </>
      }
    >
      <section data-testid="private-bridge-failed" className="flex w-full flex-col items-center">
        <StillRack crowd={crowdAt(crowd, waitedMs / HOUR_MS)} tag={t('you')} />
        <Hero
          className="mt-5"
          visual={<LoafDisc className="size-16" loafClassName="w-9" />}
          name={t(takingBack ? 'privateBridgeTakingBack' : 'privateBridgeFailedTitle')}
        />
        <p className="mt-1 text-center text-body text-balance text-muted">
          {t('privateBridgeFailedBody', { network: networkName })}
        </p>
        <DetailCard surface="fill" className="mt-4 w-full">
          <DetailRow label={t('privateBridgeStillYours')}>{usdcx(amount)}</DetailRow>
        </DetailCard>
      </section>
    </FlowLayout>
  );
};
