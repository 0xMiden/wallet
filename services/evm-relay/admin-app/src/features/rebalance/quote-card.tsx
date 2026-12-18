// The quote of the rebalance: what the relayer pays and receives, the rate, the minimum after slippage, the price
// check, the pool fee, the gas of the swap, where the output goes, the effect on the gas runway, and the time that the
// quote stays valid. The values come from the pure view model (rebalance-model.ts).
import type { ReactNode } from 'react';

import { CircleAlertIcon, LockIcon, RefreshCwIcon, TriangleAlertIcon } from 'lucide-react';

import { AddressText } from '@/components/address-text';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { ChainOk, Limits, Quote } from '@/lib/api';
import { cn } from '@/lib/utils';

import { DASH, quoteRows, slippageText } from './rebalance-model';
import type { Countdown, EffectView, QuotePanel } from './rebalance-model';

export interface QuoteCardProps {
  chain: ChainOk;
  limits: Limits;
  relayer: string;
  quote: Quote | null;
  panel: QuotePanel;
  countdown: Countdown;
  effect: EffectView;
  /** The flow is confirmed: the quote is the one that the flow sends. */
  confirmed: boolean;
  /** Ask for a quote now. Null when a retry is not possible (the flow runs). */
  onRetry: (() => void) | null;
}

function Amount({ value, unit, className }: { value: string; unit: string; className?: string }) {
  return (
    <span className={cn('numeric whitespace-nowrap', className)}>
      {value}
      {unit === '' ? null : <span className="text-muted-foreground ml-1 font-sans text-[0.85em]">{unit}</span>}
    </span>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 py-1.5">
      <dt className="text-muted-foreground text-sm">
        {label}
        {hint ? <span className="block text-xs">{hint}</span> : null}
      </dt>
      <dd className="min-w-0 text-right text-sm">{children}</dd>
    </div>
  );
}

function TimerBadge({
  countdown,
  updating,
  confirmed
}: {
  countdown: Countdown;
  updating: boolean;
  confirmed: boolean;
}) {
  if (countdown.text === '') return null;
  let icon: ReactNode = null;
  if (confirmed) icon = <LockIcon aria-hidden="true" className="size-3" />;
  else if (updating) icon = <Spinner aria-hidden="true" className="size-3 motion-reduce:animate-none" />;
  else icon = <RefreshCwIcon aria-hidden="true" className="size-3" />;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 text-xs tabular-nums',
        countdown.low && !confirmed ? 'text-foreground' : 'text-muted-foreground'
      )}
    >
      {icon}
      {countdown.text}
    </span>
  );
}

function HeroSkeleton() {
  return (
    <div className="flex flex-col gap-2" aria-hidden="true">
      <Skeleton className="h-3.5 w-20" />
      <Skeleton className="h-8 w-44" />
      <Skeleton className="h-4 w-36" />
    </div>
  );
}

export function QuoteCard(props: QuoteCardProps) {
  const { chain, limits, relayer, quote, panel, countdown, effect, confirmed, onRetry } = props;
  const rows = quote === null ? null : quoteRows(quote, chain);
  const showTimer = !confirmed && quote !== null && countdown.text !== '';

  let hero: ReactNode;
  switch (panel.mode) {
    case 'loading':
      hero = (
        <div className="flex flex-col gap-2">
          <HeroSkeleton />
          <span className="sr-only">Getting a quote</span>
        </div>
      );
      break;
    case 'error':
      hero = (
        <div className="flex flex-col items-start justify-center gap-2">
          <p role="alert" className="text-destructive flex items-start gap-1.5 text-sm">
            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>{panel.text}</span>
          </p>
          {onRetry ? (
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              <RefreshCwIcon aria-hidden="true" />
              Get a new quote
            </Button>
          ) : null}
        </div>
      );
      break;
    case 'empty':
      hero = <p className="text-muted-foreground text-sm">{panel.text === '' ? 'No quote yet.' : panel.text}</p>;
      break;
    default:
      hero =
        rows === null ? null : (
          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground text-xs">You receive</span>
            <span className="flex flex-wrap items-baseline gap-x-2">
              <Amount value={rows.receive} unit={rows.receiveSymbol} className="text-2xl leading-tight font-semibold" />
              {rows.receiveUsd ? (
                <span className="text-muted-foreground numeric text-sm">{rows.receiveUsd}</span>
              ) : null}
            </span>
            <span className="text-muted-foreground text-sm">
              You pay <Amount value={rows.pay} unit={rows.paySymbol} className="text-foreground" />
            </span>
          </div>
        );
  }

  return (
    <Card className="gap-4 py-4" aria-busy={panel.mode === 'loading' || panel.updating || undefined}>
      <CardHeader className="px-4">
        <CardTitle id="rb-quote-title" className="text-sm">
          Quote
        </CardTitle>
        <CardAction>
          <TimerBadge countdown={countdown} updating={panel.updating} confirmed={confirmed} />
        </CardAction>
      </CardHeader>
      {showTimer ? (
        <div className="px-4">
          <Progress
            value={Math.round(countdown.fraction * 100)}
            aria-label="Time left on the quote"
            className={cn('bg-muted h-1', countdown.low ? '*:bg-warning' : '*:bg-muted-foreground/50')}
          />
        </div>
      ) : null}
      <CardContent
        className={cn('flex flex-col gap-3 px-4 transition-opacity', panel.updating ? 'opacity-60' : '')}
        aria-labelledby="rb-quote-title"
      >
        {/* One height for every state, so the sheet does not jump when the quote arrives. */}
        <div aria-live="polite" className="flex min-h-20 flex-col justify-center">
          {hero}
        </div>
        <Separator />
        <dl className="flex flex-col">
          <Row label="Minimum received" hint={slippageText(limits)}>
            {rows ? <Amount value={rows.minimum} unit={rows.receiveSymbol} /> : <Dash />}
          </Row>
          <Row label="Rate">{rows && rows.rate ? <span className="numeric">{rows.rate}</span> : <Dash />}</Row>
          <Row label="Against reference price">
            {rows ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span
                    tabIndex={0}
                    className={cn(
                      'numeric focus-visible:ring-ring/50 inline-flex items-center gap-1 rounded-sm outline-none focus-visible:ring-[3px]',
                      rows.deviationWorse ? 'text-warning' : ''
                    )}
                  >
                    {rows.deviationWorse ? <TriangleAlertIcon aria-hidden="true" className="size-3.5" /> : null}
                    {rows.deviation}
                    {rows.deviationWorse ? <span className="sr-only">(worse than 1%)</span> : null}
                  </span>
                </TooltipTrigger>
                <TooltipContent>{rows.deviationTitle}</TooltipContent>
              </Tooltip>
            ) : (
              <Dash />
            )}
          </Row>
          <Row label="Pool fee">{rows ? <span className="numeric">{rows.poolFee}</span> : <Dash />}</Row>
          <Row label="Swap gas">
            {rows === null ? <Dash /> : null}
            {rows !== null && rows.gas === null ? <span className="text-muted-foreground">Not known yet</span> : null}
            {rows !== null && rows.gas !== null ? (
              <span className="inline-flex flex-wrap justify-end gap-x-2">
                <Amount value={rows.gas.amount} unit={chain.native.symbol} />
                {rows.gas.usd ? <span className="text-muted-foreground numeric">{rows.gas.usd}</span> : null}
              </span>
            ) : null}
          </Row>
          <Row label="Output goes to" hint="The relayer">
            <AddressText
              value={relayer}
              explorerBase={chain.explorerAddressUrl}
              copy
              copyLabel="Copy the relayer address"
            />
          </Row>
        </dl>
        <Separator />
        <EffectTable effect={effect} />
      </CardContent>
    </Card>
  );
}

function Dash() {
  return <span className="text-muted-foreground">{DASH}</span>;
}

function EffectTable({ effect }: { effect: EffectView }) {
  return (
    <div className="flex flex-col gap-2">
      <h4 id="rb-effect-title" className="text-sm font-medium">
        After the rebalance
      </h4>
      <table className="w-full text-sm" aria-labelledby="rb-effect-title">
        <thead>
          <tr className="text-muted-foreground text-xs">
            <td />
            <th scope="col" className="pb-1 text-right font-normal">
              Now
            </th>
            <th scope="col" className="pb-1 text-right font-normal">
              After
            </th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row" className="text-muted-foreground py-1 text-left font-normal">
              Gas balance
            </th>
            <td className="py-1 text-right">
              <Amount value={effect.balanceBefore} unit={effect.symbol} />
            </td>
            <td className="py-1 text-right font-medium">
              {effect.balanceAfter === null ? <Dash /> : <Amount value={effect.balanceAfter} unit={effect.symbol} />}
            </td>
          </tr>
          <tr>
            <th scope="row" className="text-muted-foreground py-1 text-left font-normal">
              Relays left
            </th>
            <td className="numeric py-1 text-right">{effect.leftBefore}</td>
            <td className="numeric py-1 text-right font-medium">
              {effect.leftAfter === null ? <Dash /> : effect.leftAfter}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}
