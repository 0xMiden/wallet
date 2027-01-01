import React, { FC, ReactNode } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { heroAmountTextSize } from 'components/AmountInput';
import { TokenLogo } from 'components/TokenLogo';
import { InfoHint } from 'components/ui/InfoHint';
import { MetricCard } from 'components/ui/MetricCard';
import { Pill } from 'components/ui/Pill';
import { UnverifiedTokenSheet } from 'components/UnverifiedTokenSheet';
import { cn } from 'lib/ui/util';

/** The page's one big number, the same size on every token. Only a figure too long for the line steps down. */
export const TokenDetailFigure: FC<{ text: string; children: ReactNode }> = ({ text, children }) => (
  <div
    className={cn(
      'mt-2 max-w-full text-center font-heading font-extrabold tracking-tight text-ink tabular-nums',
      text.length <= 10 ? 'text-5xl' : heroAmountTextSize(text),
      // After the size, whose own line height it replaces.
      'leading-[1.05]'
    )}
    data-testid="token-detail-figure"
  >
    {children}
  </div>
);

/** The bold line under the giant number: its move, or what the number is. */
export const TokenDetailUnder: FC<{ children: ReactNode }> = ({ children }) => (
  <p className="mt-2 text-center font-heading text-base leading-5.5 font-bold text-muted tabular-nums">{children}</p>
);

interface TokenDetailCellProps {
  label: string;
  /** The sentence behind the label's (i). */
  hint?: ReactNode;
  hintTestId?: string;
  /** A muted line under the value. */
  sub?: ReactNode;
  /** Takes the whole row: a long value with no cell beside it. */
  wide?: boolean;
  children: ReactNode;
  'data-testid'?: string;
}

/** One figure of the holdings grid: a muted label over its value, in a box. */
export const TokenDetailCell: FC<TokenDetailCellProps> = ({
  label,
  hint,
  hintTestId,
  sub,
  wide = false,
  children,
  'data-testid': dataTestId
}) => {
  const { t } = useTranslation();
  return (
    <MetricCard
      className={cn('bg-metric', wide && 'col-span-2')}
      data-testid={dataTestId}
      label={
        hint ? (
          <span className="flex items-center justify-center gap-1 font-semibold">
            {label}
            {/* Taller than the label: it hangs over the line, so boxes side by side keep one baseline. */}
            <InfoHint label={t('moreInfoAbout', { label })} className="-my-1.5" data-testid={hintTestId}>
              {hint}
            </InfoHint>
          </span>
        ) : (
          <span className="font-semibold">{label}</span>
        )
      }
      value={children}
      sub={sub}
    />
  );
};

/** The token's logo and name. An unverified token carries the warning on its own mark, where the eye already is. */
export const TokenDetailIdentity: FC<{
  tokenId: string;
  title: string;
  heading: 'h1' | 'h2';
  unverified: boolean;
}> = ({ tokenId, title, heading: Heading, unverified }) => (
  <>
    <TokenLogo
      faucetId={tokenId}
      size="2xl"
      className="size-18!"
      badge={
        unverified ? (
          <span
            className="flex size-7 items-center justify-center rounded-full bg-page"
            data-testid="token-detail-unverified-badge"
          >
            <Icon name={IconName.WarningFill} size="sm" fill="currentColor" className="text-pending-tint-ink" />
          </span>
        ) : undefined
      }
    />
    <Heading
      className="mt-3 max-w-full text-center text-hero-name wrap-break-word text-ink"
      data-testid="token-detail-title"
    >
      {title}
    </Heading>
  </>
);

/**
 * A token's name and logo are whatever its creator chose; only the list vouches for it. One pill names it, and opens
 * the sheet that says why.
 */
export const TokenDetailUnverified: FC<{ open: boolean; onOpenChange: (open: boolean) => void }> = ({
  open,
  onOpenChange
}) => {
  const { t } = useTranslation();
  return (
    <div className="mt-4 flex justify-center" data-testid="token-detail-unverified">
      <Pill
        size="md"
        tone="warning"
        onClick={() => onOpenChange(true)}
        aria-haspopup="dialog"
        aria-expanded={open}
        icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}
        trailingIcon={<Icon name={IconName.Information} size="xs" fill="currentColor" />}
        data-testid="token-detail-unverified-pill"
      >
        {t('unverifiedTokenTitle')}
      </Pill>
      <UnverifiedTokenSheet open={open} onOpenChange={onOpenChange} />
    </div>
  );
};

const BALANCE_STATE_KEYS = {
  unavailable: 'tokenDetailBalanceUnavailable',
  updating: 'tokenDetailBalanceUpdating',
  refreshFailed: 'tokenDetailBalanceRefreshFailed'
} as const;

interface PendingAmount {
  amount: string;
  symbol: string;
}

/** The lines under the available balance. Pending amounts are their own lines, never added to Available. */
export const TokenDetailBalanceLines: FC<{
  toClaim: PendingAmount | undefined;
  claiming: PendingAmount | undefined;
  state: keyof typeof BALANCE_STATE_KEYS | undefined;
}> = ({ toClaim, claiming, state }) => {
  const { t } = useTranslation();
  if (!toClaim && !claiming && !state) return null;
  return (
    <div className="mt-1 flex flex-col items-center gap-0.5 text-center text-caption-heading text-muted">
      {toClaim && (
        <p data-testid="token-detail-pending-claim">
          {t('tokenDetailToClaim', { amount: toClaim.amount, symbol: toClaim.symbol })}
        </p>
      )}
      {claiming && (
        <p data-testid="token-detail-pending-claiming">
          {t('tokenDetailClaiming', { amount: claiming.amount, symbol: claiming.symbol })}
        </p>
      )}
      {state && (
        <p
          role="status"
          className={state === 'refreshFailed' ? 'text-pending-tint-ink' : undefined}
          data-testid="token-detail-balance-state"
        >
          {t(BALANCE_STATE_KEYS[state])}
        </p>
      )}
    </div>
  );
};
