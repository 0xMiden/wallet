// The configuration of each chain: the deposits switch, the targets and the last change, one row for each served
// chain. A table from 768 px; a list on a phone. The actions open the pause dialog and the targets sheet (controls)
// through useDialogs(). A link `#configuration/<chain id>` scrolls to the row of that chain and marks it.
import { useId } from 'react';
import type { MouseEvent } from 'react';

import { PauseIcon, PencilIcon, PlayIcon, ServerOffIcon, type LucideIcon } from 'lucide-react';

import { StatusBadge } from '@/components/status-badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { ControlActionView } from '@/lib/control-model';
import { useDialogs } from '@/lib/dialogs';
import { useNow, useOverview } from '@/lib/overview-store';
import { cn } from '@/lib/utils';

import { configRows, configSummary, type ConfigRowView, type DepositsView, type TargetsCellView } from './config-model';

const DESCRIPTION =
  'The deposits switch and the contracts that a relayed batch can call. Every Worker instance uses a change within 10 seconds.';

/**
 * The state of the deposits: the badge, and who paused the chain. `detail: false` shows the badge only (the phone list
 * puts the detail in its own line).
 */
function Deposits({ view, detail = true }: { view: DepositsView; detail?: boolean }) {
  switch (view.kind) {
    case 'running':
    case 'paused':
      return (
        <div className="flex min-w-0 flex-col items-start gap-1">
          <StatusBadge tone={view.tone} icon={view.kind === 'paused' ? PauseIcon : undefined}>
            {view.text}
          </StatusBadge>
          {view.detail === null || !detail ? null : (
            <span className="text-muted-foreground text-xs break-words">{view.detail}</span>
          )}
        </div>
      );
    default:
      return <span className="text-muted-foreground text-xs">{view.text}</span>;
  }
}

function Targets({ view }: { view: TargetsCellView }) {
  if (view.kind !== 'ok') return <span className="text-muted-foreground text-xs">{view.text}</span>;
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-sm">{view.line}</span>
      <span className="text-muted-foreground text-xs break-words">{view.source}</span>
    </div>
  );
}

/** A row action. A disabled action keeps its place and its focus, and says why (tooltip and description). */
function RowAction({
  view,
  icon: IconOf,
  onPress
}: {
  view: ControlActionView;
  icon: LucideIcon;
  onPress: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const reasonId = useId();
  const button = (
    <Button
      variant="outline"
      size="sm"
      aria-label={view.label}
      aria-disabled={view.enabled ? undefined : true}
      aria-describedby={view.reason === null ? undefined : reasonId}
      className="aria-disabled:pointer-events-auto aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
      onClick={event => {
        if (view.enabled) onPress(event);
      }}
    >
      <IconOf aria-hidden="true" />
      {view.text}
    </Button>
  );
  if (view.reason === null) return button;
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <TooltipContent className="max-w-64">{view.reason}</TooltipContent>
      </Tooltip>
      <span id={reasonId} className="sr-only">
        {view.reason}
      </span>
    </>
  );
}

function RowActions({ row, className }: { row: ConfigRowView; className?: string }) {
  const { openPause, openTargets } = useDialogs();
  const { pause, edit } = row;
  if (pause === null && edit === null) return null;
  return (
    <div className={cn('flex flex-wrap items-center gap-2', className)}>
      {pause === null ? null : (
        <RowAction
          view={pause}
          icon={pause.paused ? PlayIcon : PauseIcon}
          onPress={event => openPause(row.chainId, { opener: event.currentTarget })}
        />
      )}
      {edit === null ? null : (
        <RowAction
          view={edit}
          icon={PencilIcon}
          onPress={event => openTargets(row.chainId, { opener: event.currentTarget })}
        />
      )}
    </div>
  );
}

/** The classes of a row that a link names: a ring for a moment, and room under the sticky header. */
const TARGET_CLASS =
  'scroll-mt-32 outline-none transition-colors duration-500 data-[marked]:bg-accent focus-visible:bg-accent/60';

function ChainName({ row }: { row: ConfigRowView }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="truncate text-sm font-medium">{row.name}</span>
      <span className="text-muted-foreground numeric text-xs">{row.idText}</span>
    </div>
  );
}

function ConfigTable({ rows, marked }: { rows: ConfigRowView[]; marked: number | null }) {
  return (
    <Table className="[&_td]:py-3 [&_td]:align-top [&_tr>*:first-child]:pl-6 [&_tr>*:last-child]:pr-6">
      <caption className="sr-only">The configuration of each chain</caption>
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead className="w-[18%]">Chain</TableHead>
          <TableHead className="w-[24%]">Deposits</TableHead>
          <TableHead className="w-[24%]">Targets</TableHead>
          <TableHead className="hidden xl:table-cell">Last change</TableHead>
          <TableHead className="text-right">
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map(row => (
          <TableRow
            key={row.chainId}
            tabIndex={-1}
            data-chain-target={row.chainId}
            data-marked={marked === row.chainId || undefined}
            className={TARGET_CLASS}
          >
            <TableCell>
              <ChainName row={row} />
            </TableCell>
            <TableCell className="whitespace-normal">
              <Deposits view={row.deposits} />
            </TableCell>
            <TableCell className="whitespace-normal">
              <Targets view={row.targets} />
            </TableCell>
            <TableCell className="text-muted-foreground hidden text-xs whitespace-normal xl:table-cell">
              {row.last}
            </TableCell>
            <TableCell className="w-px">
              <RowActions row={row} className="flex-nowrap justify-end" />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function ConfigList({ rows, marked }: { rows: ConfigRowView[]; marked: number | null }) {
  return (
    <ul aria-label="The configuration of each chain" className="divide-y">
      {rows.map(row => (
        <li
          key={row.chainId}
          tabIndex={-1}
          data-chain-target={row.chainId}
          data-marked={marked === row.chainId || undefined}
          className={cn('flex flex-col gap-3 px-4 py-4 sm:px-6', TARGET_CLASS)}
        >
          <div className="flex items-start justify-between gap-3">
            <ChainName row={row} />
            <div className="shrink-0">
              <Deposits view={row.deposits} detail={false} />
            </div>
          </div>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
            {row.deposits.kind === 'paused' && row.deposits.detail !== null ? (
              <>
                <dt className="text-muted-foreground">Deposits</dt>
                <dd>{row.deposits.detail}</dd>
              </>
            ) : null}
            <dt className="text-muted-foreground pt-0.5">Targets</dt>
            <dd>
              <Targets view={row.targets} />
            </dd>
            <dt className="text-muted-foreground">Last change</dt>
            <dd className="text-muted-foreground">{row.last}</dd>
          </dl>
          <RowActions row={row} />
        </li>
      ))}
    </ul>
  );
}

function LoadingRows() {
  return (
    <div aria-hidden="true" className="divide-y">
      {Array.from({ length: 4 }, (_, index) => (
        <div key={index} className="flex items-center justify-between gap-4 px-4 py-4 sm:px-6">
          <div className="flex flex-col gap-2">
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-3 w-20" />
          </div>
          <Skeleton className="hidden h-5 w-20 md:block" />
          <Skeleton className="hidden h-4 w-36 md:block" />
          <Skeleton className="h-8 w-32" />
        </div>
      ))}
    </div>
  );
}

export function ChainsConfigCard({ marked }: { marked: number | null }) {
  const overview = useOverview();
  const now = useNow(15_000);
  const rows = overview === null ? null : configRows(overview.chains, now);
  const titleId = useId();

  let body = (
    <>
      <span className="sr-only">Loading the chains.</span>
      <LoadingRows />
    </>
  );
  if (rows !== null && rows.length === 0) {
    body = (
      <CardContent className="py-6">
        <Empty className="border p-8 md:p-10">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ServerOffIcon aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle className="text-base">No chains</EmptyTitle>
            <EmptyDescription>The Worker serves no chain.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </CardContent>
    );
  } else if (rows !== null) {
    body = (
      <>
        <div className="hidden md:block">
          <ConfigTable rows={rows} marked={marked} />
        </div>
        <div className="md:hidden">
          <ConfigList rows={rows} marked={marked} />
        </div>
      </>
    );
  }

  return (
    <section aria-labelledby={titleId}>
      <Card className="gap-0 overflow-hidden py-0" aria-busy={rows === null || undefined}>
        <CardHeader className="border-b px-4 py-4 sm:px-6 [.border-b]:pb-4">
          <CardTitle>
            <h2 id={titleId} className="text-base leading-none font-semibold tracking-tight">
              Chains
            </h2>
          </CardTitle>
          <CardDescription>{DESCRIPTION}</CardDescription>
          {rows === null || rows.length === 0 ? null : (
            <>
              <CardAction className="text-muted-foreground hidden self-center text-xs whitespace-nowrap sm:block">
                {configSummary(rows)}
              </CardAction>
              {/* A phone has no room beside the description: the summary goes under it. One copy shows at a time. */}
              <p className="text-muted-foreground text-xs sm:hidden">{configSummary(rows)}</p>
            </>
          )}
        </CardHeader>
        {body}
      </Card>
    </section>
  );
}
