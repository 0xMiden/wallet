import React, { FC, ReactNode } from 'react';

import { motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { NetworkLogo } from 'components/NetworkChip';
import { TokenLogo } from 'components/TokenLogo';
import { Notice } from 'components/ui/Notice';
import { Pill } from 'components/ui/Pill';
import { PositionHealthBar, PositionHealthBarProps } from 'components/ui/PositionHealthBar';
import { useSprings } from 'lib/animation';
import type { BorrowLevel } from 'lib/borrow/types';
import { evmChainSlug } from 'lib/remote-config/chains';
import { cn } from 'lib/ui/util';
import { depositNetworkName } from 'screens/deposit-flow/pending-deposit-route';
import { TransactionStepRow } from 'screens/generating-transaction/components';
import type { TransactionStepState } from 'screens/generating-transaction/types';

import { percentText } from './format';

const LEVEL: Record<BorrowLevel, { health: PositionHealthBarProps['health']; key: string; room: string; ink: string }> =
  {
    calm: { health: 'safe', key: 'borrowLevelCalm', room: 'borrowRoomCalm', ink: 'text-positive-tint-ink' },
    watch: { health: 'caution', key: 'borrowLevelWatch', room: 'borrowRoomWatch', ink: 'text-pending-tint-ink' },
    act: { health: 'danger', key: 'borrowLevelAct', room: 'borrowRoomAct', ink: 'text-negative-tint-ink' }
  };
export const levelInk = (level: BorrowLevel): string => LEVEL[level].ink;

/** How far ETH can fall before a sale: the bar that Perps shows for a position, and one line of text. */
export const RoomBar: FC<{ level: BorrowLevel; roomBps: bigint; className?: string }> = ({
  level,
  roomBps,
  className
}) => {
  const { t } = useTranslation();
  const line = t(LEVEL[level].room, { percent: percentText(roomBps) });
  return (
    <div className={className} aria-live="polite">
      <PositionHealthBar
        health={LEVEL[level].health}
        distanceToLiqPct={Number(roomBps / 100n)}
        label={t(LEVEL[level].key)}
        aria-label={line}
      />
      <p className={cn('mt-1 text-body-sm', level === 'calm' ? 'text-muted' : LEVEL[level].ink)}>{line}</p>
    </div>
  );
};

/** A choice for an amount. */
export const AmountChip: FC<{ label: string; on: boolean; disabled?: boolean; onClick: () => void }> = ({
  label,
  on,
  ...rest
}) => (
  <Pill
    tone="neutral"
    selected={on}
    className={on ? 'bg-accent-borrow text-accent-borrow-on hover:bg-accent-borrow active:bg-accent-borrow' : undefined}
    {...rest}
  >
    {label}
  </Pill>
);

/** The token that an amount field is in: its mark and its symbol. */
export const AmountUnit: FC<{ faucetId: string | undefined; symbol: string }> = ({ faucetId, symbol }) => (
  <span className="flex items-center gap-1.5 text-title-section text-ink">
    <TokenLogo faucetId={faucetId} size="sm" />
    {symbol}
  </span>
);

const stateOf = (index: number, step: number): TransactionStepState => {
  switch (Math.sign(index - step)) {
    case -1:
      return 'complete';
    case 0:
      return 'active';
    default:
      return 'pending';
  }
};

/** The steps of an operation. `meta` is a short value beside the step that runs, such as the time that is left. */
export const Steps: FC<{ labels: string[]; step: number; meta?: string }> = ({ labels, step, meta }) => (
  // The label of a step row has no room below its line, which cuts a "g". These labels have one.
  <div className="-mx-4 [&_span.truncate]:leading-[1.3]" data-testid="borrow-steps">
    {labels.map((label, index) => (
      <TransactionStepRow
        key={label}
        step={{ id: label, labelKey: label, defaultLabel: label }}
        label={label}
        state={stateOf(index, step)}
        isLast={index === labels.length - 1}
        meta={index === step ? meta : undefined}
        accent="borrow"
      />
    ))}
  </div>
);

interface RouteProps {
  chainId: number;
  /** The faucets of the coin that goes to the loan, and of the coin that comes back. */
  out: string | undefined;
  back: string | undefined;
  /** 0: the first coin is on its way. 1: Aave has it. 2: the other coin is on its way back. */
  step: number;
  /** Nothing goes out: a coin only comes back. */
  oneWay?: boolean;
}

/** Miden on the left and the loan on its chain on the right. A coin goes over, another comes back. */
export const Route: FC<RouteProps> = ({ chainId, out, back, step, oneWay = false }) => {
  const { t } = useTranslation();
  const springs = useSprings();
  const place = (at: number) => `calc(40px + (100% - 80px) * ${at})`;
  const end = 'absolute top-0 flex w-24 flex-col items-center gap-2 text-center text-caption text-muted';
  const box = 'grid size-16 place-items-center rounded-2xl bg-fill';
  const coin = 'absolute top-8 -ml-5 -mt-5 rounded-full drop-shadow-md';
  return (
    <div className="relative mt-6 h-28">
      <span aria-hidden="true" className="absolute inset-x-20 top-8 border-t-2 border-dotted border-ink/25" />
      <span className={cn(end, '-left-2')}>
        <span className={box}>
          <NetworkLogo kind="miden" size="md" />
        </span>
        {t('miden')}
      </span>
      <span className={cn(end, '-right-2')}>
        <span className={box}>
          <NetworkLogo kind="ethereum" network={evmChainSlug(chainId)} size="md" />
        </span>
        {t('borrowRouteLoan', { chain: depositNetworkName(chainId) })}
      </span>
      {!oneWay && (
        <motion.span
          aria-hidden="true"
          className={coin}
          initial={{ left: place(0), opacity: 0 }}
          animate={{
            left: place(step === 0 ? 0.5 : 1),
            opacity: 1,
            scale: step === 0 ? 1 : 0.6,
            y: step === 0 ? 0 : -30
          }}
          transition={springs.standard}
        >
          <TokenLogo faucetId={out} size="lg" />
        </motion.span>
      )}
      {(oneWay || step >= 1) && (
        <motion.span
          aria-hidden="true"
          className={coin}
          initial={{ left: place(1), opacity: 0, scale: 0.4 }}
          animate={
            oneWay || step >= 2
              ? { left: place(0.5), opacity: 1, scale: 1, y: 0 }
              : { left: place(1), opacity: 1, scale: 0.6, y: 26 }
          }
          transition={springs.standard}
        >
          <TokenLogo faucetId={back} size="lg" />
        </motion.span>
      )}
    </div>
  );
};

/** A value that changes: what it is now, and what it will be. */
export const Change: FC<{ label: string; from: ReactNode; to?: ReactNode; tone?: string; 'data-testid'?: string }> = ({
  label,
  from,
  to,
  tone,
  'data-testid': testId
}) => (
  <div className="flex items-baseline justify-between gap-3 py-2" data-testid={testId}>
    <span className="shrink-0 text-body-sm text-muted">{label}</span>
    <span className="flex min-w-0 flex-wrap items-baseline justify-end gap-x-2 text-right text-value tabular-nums">
      <span className={cn(to === undefined ? 'text-ink' : 'text-muted line-through decoration-ink/25')}>{from}</span>
      {to !== undefined && <span className={cn('text-ink', tone)}>{to}</span>}
    </span>
  </div>
);

/** A `TextAction` under the text of a `Notice`: its 44px tap area goes into the padding of the notice. */
export const NOTICE_ACTION = '-mb-2.5 -ml-1';

/** The values on the page are old: the newest read failed. */
export const StaleNotice: FC<{ className?: string }> = ({ className }) => {
  const { t } = useTranslation();
  return (
    <Notice tone="warning" variant="inline" role="status" className={className} data-testid="borrow-stale">
      {t('borrowStale')}
    </Notice>
  );
};
