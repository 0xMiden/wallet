import React from 'react';

import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { Sparkline } from 'components/ui/Sparkline';
import { UsdAmount } from 'components/ui/TokenAmount';
import type { PerformanceNote, PerformanceResult } from 'lib/command-ai/performance';
import { formatAmountDisplay, formatUsdDisplay } from 'lib/i18n/amount-display';

const formatDate = (at: number) => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

const sign = (value: number) => (value >= 0.005 ? '+' : value <= -0.005 ? '-' : '');

export const signedUsd = (value: number): string => `${sign(value)}${formatUsdDisplay(Math.abs(value))}`;

const signedPct = (value: number): string =>
  `${sign(value)}${Math.abs(value).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;

/** The headline: what prices did to the value, with its percent of the time-weighted base. */
export function performanceHeadline(result: PerformanceResult): string {
  return result.changePct === null
    ? signedUsd(result.change)
    : `${signedUsd(result.change)} (${signedPct(result.changePct)})`;
}

export function performanceTitle(result: PerformanceResult, t: TFunction): string {
  return result.assetSymbol
    ? t('commandAiPerformanceAssetTitle', { symbol: result.assetSymbol })
    : t('commandAiPerformanceTitle');
}

/** The one line the conversation keeps, which stays on the device like every turn. */
export function performanceSummary(result: PerformanceResult, t: TFunction, hidden: boolean): string {
  const figure =
    result.mode === 'empty'
      ? t('commandAiPerformanceEmpty')
      : hidden
        ? t('commandMaskedBalance')
        : result.mode === 'amounts'
          ? t('commandAiPerformanceNoteAmounts')
          : performanceHeadline(result);
  return `${performanceTitle(result, t)}: ${figure}`;
}

function noteText(note: PerformanceNote, t: TFunction): string {
  switch (note.kind) {
    case 'unpriced':
      return t('commandAiPerformanceNoteUnpriced', { symbols: note.symbols.join(', ') });
    case 'noHistory':
      return t('commandAiPerformanceNoteNoHistory', { symbols: note.symbols.join(', ') });
    case 'historyStart':
      return t('commandAiPerformanceNoteHistoryStart', { date: formatDate(note.at) });
    case 'historyGap':
      return t('commandAiPerformanceNoteHistoryGap');
    case 'clipped':
      return t('commandAiPerformanceNoteClipped');
    case 'recorded':
      return t('commandAiPerformanceNoteRecorded');
  }
}

const ROW =
  'flex items-center justify-between gap-3 rounded-xl border border-hairline/70 bg-page/55 px-3.5 py-2 text-body-sm';

function FactRow({ label, children }: { label: string; children: React.ReactNode }): React.ReactElement {
  return (
    <li className={ROW}>
      <span className="truncate text-muted">{label}</span>
      <span className="shrink-0 font-medium text-ink tabular-nums">{children}</span>
    </li>
  );
}

/** The figures of a performance answer, all computed on the device. Hidden balances mask every figure and the chart. */
export function PerformanceAnswer({
  result,
  hidden
}: {
  result: PerformanceResult;
  hidden: boolean;
}): React.ReactElement {
  const { t } = useTranslation();
  const masked = t('commandMaskedBalance');
  // A calendar period ends at the next one's start, so its last day is the one before.
  const period = t('commandAiPerformancePeriod', {
    start: formatDate(result.startMs),
    end: formatDate(result.endMs - 1)
  });
  const notes = [
    // Amounts with a no-history note come from missing history, not a missing USD price.
    ...(result.mode === 'amounts' && !result.notes.some(note => note.kind === 'noHistory')
      ? [t('commandAiPerformanceNoteAmounts')]
      : []),
    ...result.notes.map(note => noteText(note, t))
  ];
  const values = result.series.map(point => point.value);
  const high = result.series.reduce((top, point) => (point.value > top.value ? point : top), result.series[0]!);
  const low = result.series.reduce((bottom, point) => (point.value < bottom.value ? point : bottom), result.series[0]!);
  const up = result.change >= 0;

  if (result.mode === 'empty') {
    return (
      <div className="rounded-2xl border border-hairline bg-page/80 px-4 py-3.5 shadow-xs">
        <p className="text-caption text-muted">
          <span data-testid="command-ai-performance-period">{period}</span>
        </p>
        <p className="text-xl font-semibold text-ink">{t('commandAiPerformanceEmpty')}</p>
      </div>
    );
  }

  return (
    <>
      <div className="rounded-2xl border border-hairline bg-page/80 px-4 py-3.5 shadow-xs">
        <p className="text-caption text-muted">
          {result.mode !== 'amounts' &&
            `${t(result.mode === 'recorded' ? 'commandAiPerformanceRecordedChange' : 'commandAiPerformancePriceChange')} · `}
          <span data-testid="command-ai-performance-period">{period}</span>
        </p>
        {result.mode !== 'amounts' && (
          <p
            data-testid="command-ai-performance-change"
            className={`text-2xl font-semibold tabular-nums ${hidden ? 'text-ink' : up ? 'text-accent-receive-ink' : 'text-negative-tint-ink'}`}
          >
            {hidden ? masked : performanceHeadline(result)}
          </p>
        )}
        {!hidden && result.mode === 'value' && result.deposits < 0.005 && result.withdrawals < 0.005 && (
          <p className="text-body-sm text-muted">{t('commandAiPerformanceNoFlows')}</p>
        )}
      </div>

      {!hidden && values.length >= 3 && (
        <figure
          data-testid="command-ai-performance-chart"
          aria-label={t('commandAiPerformanceChart')}
          className={`flex flex-col gap-1.5 ${up ? 'text-accent-receive-ink' : 'text-negative-tint-ink'}`}
        >
          <Sparkline points={values} width={320} height={72} strokeWidth={2} smooth className="h-18 w-full" />
          <figcaption className="flex justify-between gap-3 text-caption text-muted tabular-nums">
            <span>
              {t('commandAiPerformanceLow')} <UsdAmount amount={low.value} /> · {formatDate(low.at)}
            </span>
            <span>
              {t('commandAiPerformanceHigh')} <UsdAmount amount={high.value} /> · {formatDate(high.at)}
            </span>
          </figcaption>
        </figure>
      )}

      <ul className="flex flex-col gap-1.5">
        {result.mode !== 'amounts' && (
          <>
            <FactRow label={t('commandAiPerformanceStartValue')}>
              {hidden ? masked : <UsdAmount amount={result.startValue} />}
            </FactRow>
            <FactRow label={t('commandAiPerformanceEndValue')}>
              {hidden ? masked : <UsdAmount amount={result.endValue} />}
            </FactRow>
          </>
        )}
        {result.deposits >= 0.005 && (
          <FactRow label={t('commandAiPerformanceDeposits')}>
            {hidden ? masked : <UsdAmount amount={result.deposits} />}
          </FactRow>
        )}
        {result.withdrawals >= 0.005 && (
          <FactRow label={t('commandAiPerformanceWithdrawals')}>
            {hidden ? masked : <UsdAmount amount={result.withdrawals} />}
          </FactRow>
        )}
        {result.fees >= 0.005 && (
          <FactRow label={t('commandAiPerformanceFees')}>
            {hidden ? masked : <UsdAmount amount={result.fees} />}
          </FactRow>
        )}
        {result.amounts.map(amount => (
          <FactRow key={amount.symbol} label={amount.symbol}>
            {hidden
              ? masked
              : t('commandAiPerformanceAmount', {
                  start: formatAmountDisplay(amount.start, { decimals: amount.decimals, grouping: true }),
                  end: formatAmountDisplay(amount.end, { decimals: amount.decimals, grouping: true })
                })}
          </FactRow>
        ))}
      </ul>

      {result.movers.length > 0 && result.assetSymbol === null && (
        <div className="flex flex-col gap-1.5">
          <p className="text-caption font-semibold uppercase tracking-wider text-muted">
            {t('commandAiPerformanceMovers')}
          </p>
          <ul className="flex flex-col gap-1.5">
            {result.movers.map(mover => (
              <li key={mover.symbol} className={ROW}>
                <span className="truncate font-medium text-ink">{mover.symbol}</span>
                <span className="shrink-0 text-caption text-muted tabular-nums">
                  {hidden ? masked : signedUsd(mover.change)}
                  {!hidden &&
                    mover.pricePct !== null &&
                    ` · ${t('commandAiPerformancePriceMove', { change: signedPct(mover.pricePct) })}`}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {notes.length > 0 && (
        <ul className="flex flex-col gap-1 text-caption text-muted">
          {notes.map(note => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
    </>
  );
}
