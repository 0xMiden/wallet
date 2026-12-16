// The sticky header: the product, the facts of the environment (relayer, gas mode, revision), the "Updated" time,
// Refresh, the theme menu and the user menu, then the tabs of the page (`nav`) on a second row.
//
// Under 1024 px the facts do not fit on the first row. They go to EnvironmentStrip, a row under the header that is not
// sticky: it scrolls away, so on a phone the sticky part is only the two rows of controls and tabs. Under 640 px the
// "Updated" time also goes to the strip. Each part of the strip wraps, so no state is wider than the screen.
import type { ReactNode } from 'react';

import { RefreshCwIcon } from 'lucide-react';

import { AddressText } from '@/components/address-text';
import { ProductMark } from '@/components/product-mark';
import { ThemeToggle } from '@/components/theme-toggle';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { UserMenu } from '@/components/user-menu';
import type { Overview } from '@/lib/api';
import { relativeTime } from '@/lib/format';
import { gasModeOutage, modeText } from '@/lib/gas-mode';
import { useNow, useOverviewActions, useOverviewState, useUpdatedText } from '@/lib/overview-store';
import { pageHash } from '@/lib/page-hash';
import { cn } from '@/lib/utils';

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <dt className="text-muted-foreground text-xs whitespace-nowrap">{label}</dt>
      <dd className="flex min-w-0 items-center">{children}</dd>
    </div>
  );
}

function UpdatedText({ className }: { className?: string }) {
  const updated = useUpdatedText();
  return (
    <span
      className={cn('text-muted-foreground text-xs whitespace-nowrap', className)}
      title={updated.title ?? undefined}
    >
      {updated.text}
    </span>
  );
}

/** Where the gas mode comes from, for the tooltip of the gas mode badge. */
function gasModeSource(overview: Overview, now: number): string {
  const view = overview.gasMode;
  if (view === null) return 'From the deploy config. This Worker cannot change it from the dashboard.';
  const outage = gasModeOutage(view);
  if (outage !== null) return outage;
  if (view.source === 'deploy') return 'From the deploy config. Open Configuration to change it.';
  if (view.change === null) return 'Set here. Open Configuration to change it.';
  return `Set here by ${view.change.by}, ${relativeTime(view.change.at, now)}. Open Configuration to change it.`;
}

/** The gas mode as a badge. A link to the Configuration tab, where the operator can change it. */
function GasModeBadge({ overview }: { overview: Overview }) {
  const now = useNow(15_000);
  const name = modeText(overview.mode);
  const source = gasModeSource(overview, now);
  const down = gasModeOutage(overview.gasMode) !== null;
  const setHere = overview.gasMode?.source === 'dashboard';
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge asChild variant={down ? 'destructive' : 'secondary'}>
          <a href={pageHash('configuration')} aria-label={`Gas mode ${name}. ${source}`}>
            {name}
            {setHere ? <span className="font-normal opacity-70">set here</span> : null}
          </a>
        </Badge>
      </TooltipTrigger>
      <TooltipContent className="max-w-72">{source}</TooltipContent>
    </Tooltip>
  );
}

/** The skeleton of the facts. Each part wraps, so the skeleton is never wider than the screen. */
function FactsSkeleton({ className }: { className?: string }) {
  return (
    <div className={cn('flex min-w-0 flex-wrap items-center gap-x-6 gap-y-2', className)} aria-hidden="true">
      <Skeleton className="h-4 w-40" />
      <Skeleton className="h-4 w-24" />
      <Skeleton className="h-4 w-24" />
    </div>
  );
}

function EnvironmentFacts({ className }: { className?: string }) {
  const { overview, phase } = useOverviewState();
  if (overview === null) return phase === 'loading' ? <FactsSkeleton className={className} /> : null;
  const revision = overview.revision.slice(0, 7) || 'Unknown';
  return (
    <dl className={cn('flex min-w-0 flex-wrap items-center gap-x-6 gap-y-1.5', className)}>
      <Fact label="Relayer">
        <AddressText value={overview.relayer} copy copyLabel={`Copy the relayer address ${overview.relayer}`} />
      </Fact>
      <Fact label="Gas mode">
        <GasModeBadge overview={overview} />
      </Fact>
      <Fact label="Revision">
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              tabIndex={0}
              className="focus-visible:ring-ring/50 rounded-sm font-mono text-[0.8125rem] outline-none focus-visible:ring-[3px]"
            >
              {revision}
            </span>
          </TooltipTrigger>
          <TooltipContent className="font-mono">{overview.revision || 'Unknown'}</TooltipContent>
        </Tooltip>
      </Fact>
    </dl>
  );
}

/** The facts under the header on a screen under 1024 px. Not sticky. */
export function EnvironmentStrip() {
  const { overview, phase } = useOverviewState();
  if (overview === null && phase !== 'loading') return null;
  return (
    <div className="border-b lg:hidden">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-x-6 gap-y-1.5 px-4 py-2 sm:px-6">
        <EnvironmentFacts />
        <UpdatedText className="sm:hidden" />
      </div>
    </div>
  );
}

/** `actions`: controls of features that go before the theme menu (the alerts bell). */
export function AppHeader({ nav, actions }: { nav?: ReactNode; actions?: ReactNode }) {
  const { overview, phase, refreshing, sessionEnded } = useOverviewState();
  const { refresh } = useOverviewActions();
  // The facts (or their skeleton) show while data is on screen or on the way. Else the separator goes too.
  const factsShown = overview !== null || phase === 'loading';

  return (
    <header className="bg-background/95 supports-[backdrop-filter]:bg-background/80 sticky top-0 z-40 border-b backdrop-blur">
      <div className="mx-auto flex h-14 max-w-7xl items-center gap-4 px-4 sm:px-6 lg:px-8">
        <div className="flex shrink-0 items-center gap-2.5">
          <ProductMark />
          <span className="text-sm font-semibold tracking-tight">EVM relay</span>
        </div>
        {factsShown ? (
          <Separator orientation="vertical" className="hidden data-[orientation=vertical]:h-5 lg:block" />
        ) : null}
        <EnvironmentFacts className="hidden flex-nowrap lg:flex" />
        <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-2">
          <UpdatedText className="hidden sm:inline" />
          <Button
            variant="outline"
            size="sm"
            aria-busy={refreshing || undefined}
            disabled={sessionEnded}
            onClick={() => {
              refresh().catch(() => {});
            }}
          >
            <RefreshCwIcon aria-hidden="true" className={cn(refreshing && 'animate-spin motion-reduce:animate-none')} />
            <span className="sr-only sm:not-sr-only">Refresh</span>
          </Button>
          {actions}
          <ThemeToggle />
          <UserMenu />
        </div>
      </div>
      {nav ? <div className="mx-auto max-w-7xl px-2 sm:px-4 lg:px-6">{nav}</div> : null}
    </header>
  );
}
