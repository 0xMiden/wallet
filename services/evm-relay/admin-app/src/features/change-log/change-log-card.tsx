// The change log card, the last card of the Configuration tab: who changed what, newest first, in groups of one day.
// Each change is one compact row: the icon of its kind, the sentence, the values (`before → after`), the operator and
// the time. A change with detail lines opens in place. The words and the paging are in change-log-model.ts; the
// requests in use-change-log.ts.
import { useEffect, useId, useRef, useState } from 'react';

import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowDownToLineIcon,
  ArrowRightLeftIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleDotIcon,
  FuelIcon,
  HistoryIcon,
  InfoIcon,
  ListChecksIcon,
  MailIcon,
  PauseIcon,
  PlayIcon,
  RotateCwIcon,
  ServerIcon,
  TriangleAlertIcon,
  type LucideIcon
} from 'lucide-react';

import { InlineError } from '@/components/inline-error';
import { TimeTooltip } from '@/components/relative-time';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import type { AuditEntry } from '@/lib/api';
import { SESSION_TEXT } from '@/lib/errors';
import { relativeTime } from '@/lib/format';
import { useNow } from '@/lib/overview-store';
import { cn } from '@/lib/utils';

import {
  CHANGE_LOG_DESCRIPTION,
  CHANGE_LOG_EMPTY_TEXT,
  CHANGE_LOG_EMPTY_TITLE,
  CHANGE_LOG_OLD_TEXT,
  changeKind,
  changeSentence,
  changeValues,
  changeValuesLabel,
  countText,
  groupByDay,
  type ChangeKind
} from './change-log-model';
import { useChangeLog } from './use-change-log';

const KIND: Record<ChangeKind, { icon: LucideIcon; className: string }> = {
  pause: { icon: PauseIcon, className: 'bg-muted text-muted-foreground' },
  resume: { icon: PlayIcon, className: 'bg-success/10 text-success' },
  targets: { icon: ListChecksIcon, className: 'bg-info/10 text-info' },
  'gas-mode': { icon: FuelIcon, className: 'bg-warning/10 text-warning' },
  rpc: { icon: ServerIcon, className: 'bg-info/10 text-info' },
  rebalance: { icon: ArrowRightLeftIcon, className: 'bg-success/10 text-success' },
  bridge: { icon: ArrowDownToLineIcon, className: 'bg-success/10 text-success' },
  sender: { icon: MailIcon, className: 'bg-info/10 text-info' },
  other: { icon: CircleDotIcon, className: 'bg-muted text-muted-foreground' }
};

function KindIcon({ kind }: { kind: ChangeKind }) {
  const { icon: IconOf, className } = KIND[kind];
  return (
    <span aria-hidden="true" className={cn('flex size-7 shrink-0 items-center justify-center rounded-md', className)}>
      <IconOf className="size-3.5" />
    </span>
  );
}

function Entry({ entry, now }: { entry: AuditEntry; now: number }) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const values = changeValues(entry);
  const count = entry.details.length;
  return (
    <li data-audit-id={entry.id} className="flex gap-3 px-4 py-3 sm:px-6">
      <KindIcon kind={changeKind(entry.action)} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <p className="min-w-0 text-sm font-medium break-words">{changeSentence(entry)}</p>
          <TimeTooltip
            at={entry.at}
            text={relativeTime(entry.at, now)}
            className="text-muted-foreground shrink-0 text-xs whitespace-nowrap"
          />
        </div>
        <div className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          {values === null ? null : (
            <span className="text-foreground/90 min-w-0 font-mono text-[0.75rem] break-all">
              <span className="sr-only">{changeValuesLabel(values)}</span>
              <span aria-hidden="true">
                {values.before === null ? null : (
                  <>
                    <span className="text-muted-foreground">{values.before}</span>
                    <span className="text-muted-foreground px-1">→</span>
                  </>
                )}
                {values.after}
              </span>
            </span>
          )}
          {values === null ? null : <span aria-hidden="true">·</span>}
          <span className="min-w-0 break-all">{entry.by}</span>
        </div>
        {count === 0 ? null : (
          <div className="flex flex-col items-start gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-muted-foreground hover:text-foreground -ml-2 h-7 gap-1 px-2 text-xs"
              aria-expanded={open}
              aria-controls={detailsId}
              onClick={() => setOpen(current => !current)}
            >
              <ChevronRightIcon
                aria-hidden="true"
                className={cn('size-3.5 transition-transform motion-reduce:transition-none', open && 'rotate-90')}
              />
              {open ? 'Hide details' : `Show ${count === 1 ? '1 detail' : `${count} details`}`}
            </Button>
            <AnimatePresence initial={false}>
              {open ? (
                <motion.ul
                  id={detailsId}
                  key="details"
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={{ duration: 0.18, ease: 'easeOut' }}
                  className="bg-muted/40 w-full overflow-hidden rounded-md border"
                >
                  {entry.details.map((line, index) => (
                    <li
                      key={`${index}-${line}`}
                      className="px-3 py-1.5 font-mono text-[0.75rem] break-all first:pt-2 last:pb-2"
                    >
                      {line}
                    </li>
                  ))}
                </motion.ul>
              ) : null}
            </AnimatePresence>
          </div>
        )}
      </div>
    </li>
  );
}

function LoadingEntries() {
  return (
    <div aria-hidden="true" className="divide-y">
      {Array.from({ length: 5 }, (_, index) => (
        <div key={index} className="flex gap-3 px-4 py-3 sm:px-6">
          <Skeleton className="size-7 rounded-md" />
          <div className="flex flex-1 flex-col gap-2">
            <div className="flex justify-between gap-4">
              <Skeleton className="h-4 w-56 max-w-[70%]" />
              <Skeleton className="h-3 w-14" />
            </div>
            <Skeleton className="h-3 w-40" />
          </div>
        </div>
      ))}
    </div>
  );
}

function RetryButton({ busy, disabled, onRetry }: { busy: boolean; disabled: boolean; onRetry: () => void }) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="text-foreground shrink-0"
      aria-disabled={disabled || busy || undefined}
      aria-busy={busy || undefined}
      onClick={() => {
        if (!disabled && !busy) onRetry();
      }}
    >
      {busy ? (
        <Spinner aria-hidden="true" className="motion-reduce:animate-none" />
      ) : (
        <RotateCwIcon aria-hidden="true" />
      )}
      Try again
    </Button>
  );
}

export function ChangeLogCard() {
  const { state, retry, loadMore, sessionEnded } = useChangeLog();
  const now = useNow(15_000);
  const titleId = useId();

  // "Load more" goes away on the last page: the focus then goes to the count line.
  const countRef = useRef<HTMLParagraphElement | null>(null);
  const moreHadFocus = useRef(false);
  const hasMore = state.nextCursor !== null;
  useEffect(() => {
    if (!hasMore && moreHadFocus.current) {
      moreHadFocus.current = false;
      countRef.current?.focus();
    }
  }, [hasMore]);

  let body;
  switch (state.phase) {
    case 'old':
      body = (
        <CardContent className="py-5">
          <p className="text-muted-foreground flex items-start gap-2 text-sm">
            <InfoIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            {CHANGE_LOG_OLD_TEXT}
          </p>
        </CardContent>
      );
      break;
    case 'failed':
      body = (
        <CardContent className="py-6">
          <Empty className="border-destructive/30 border p-8">
            <EmptyHeader>
              <EmptyMedia variant="icon" className="bg-destructive/10 text-destructive">
                <CircleAlertIcon aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle className="text-base">Could not load the change log</EmptyTitle>
              <EmptyDescription role="alert">{state.error}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <RetryButton busy={state.refreshing} disabled={sessionEnded} onRetry={retry} />
            </EmptyContent>
          </Empty>
        </CardContent>
      );
      break;
    case 'ready':
      body =
        state.entries.length === 0 ? (
          <CardContent className="py-6">
            <Empty className="border p-8">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <HistoryIcon aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle className="text-base">{CHANGE_LOG_EMPTY_TITLE}</EmptyTitle>
                <EmptyDescription>{CHANGE_LOG_EMPTY_TEXT}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </CardContent>
        ) : (
          <div className="flex flex-col">
            {groupByDay(state.entries, now).map(group => (
              <section key={group.key} aria-label={group.label}>
                <h3 className="bg-muted/40 text-muted-foreground border-b px-4 py-1.5 text-xs font-medium sm:px-6">
                  {group.label}
                </h3>
                <ol className="divide-y border-b">
                  {group.entries.map(entry => (
                    <Entry key={entry.id} entry={entry} now={now} />
                  ))}
                </ol>
              </section>
            ))}
          </div>
        );
      break;
    default:
      body = sessionEnded ? (
        <CardContent className="py-5">
          <p className="text-muted-foreground text-sm">{SESSION_TEXT}</p>
        </CardContent>
      ) : (
        <>
          <span className="sr-only">Loading the change log.</span>
          <LoadingEntries />
        </>
      );
  }

  const ready = state.phase === 'ready' && state.entries.length > 0;
  return (
    <section aria-labelledby={titleId}>
      <Card className="gap-0 overflow-hidden py-0" aria-busy={state.phase === 'loading' || undefined}>
        <CardHeader className="border-b px-4 py-4 sm:px-6 [.border-b]:pb-4">
          <CardTitle>
            <h2 id={titleId} className="text-base leading-none font-semibold tracking-tight">
              Change log
            </h2>
          </CardTitle>
          <CardDescription>{CHANGE_LOG_DESCRIPTION}</CardDescription>
        </CardHeader>
        <AnimatePresence initial={false}>
          {state.phase === 'ready' && state.error !== null ? (
            <motion.div
              key="refresh-error"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
              className="border-b px-4 py-3 sm:px-6"
            >
              <Alert variant="warning">
                <TriangleAlertIcon aria-hidden="true" />
                <AlertDescription className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <span className="text-foreground">{`Could not refresh the change log. ${state.error}`}</span>
                  <RetryButton busy={state.refreshing} disabled={sessionEnded} onRetry={retry} />
                </AlertDescription>
              </Alert>
            </motion.div>
          ) : null}
        </AnimatePresence>
        {body}
        {ready ? (
          <CardFooter className="flex-col items-stretch gap-3 px-4 py-3 sm:px-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p
                ref={countRef}
                tabIndex={-1}
                aria-live="polite"
                className="text-muted-foreground text-sm tabular-nums outline-none"
              >
                {countText(state)}
              </p>
              {hasMore ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-busy={state.loadingMore || undefined}
                  aria-disabled={state.loadingMore || sessionEnded || undefined}
                  onFocus={() => {
                    moreHadFocus.current = true;
                  }}
                  onBlur={() => {
                    moreHadFocus.current = false;
                  }}
                  onClick={() => {
                    if (!state.loadingMore && !sessionEnded) loadMore();
                  }}
                >
                  {state.loadingMore ? <Spinner aria-hidden="true" className="motion-reduce:animate-none" /> : null}
                  {state.loadingMore ? 'Loading' : 'Load more'}
                </Button>
              ) : null}
            </div>
            <InlineError>{state.moreError}</InlineError>
          </CardFooter>
        ) : null}
      </Card>
    </section>
  );
}
