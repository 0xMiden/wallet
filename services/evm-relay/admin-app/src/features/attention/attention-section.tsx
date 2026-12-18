// The top of the page: one line for each chain that needs an operator (gas critical, paused, gas low, not checked),
// the most severe first, each with its one shortcut. With nothing to show, one quiet line says so, so the page moves
// little between the two states. The texts and the rules come from attention-model.ts.
//
// One card with a list, not one Alert per line: six alerts stack six borders and six icons for one fact ("these chains
// need you"), and each `role="alert"` would speak again at every refresh. In one card, one line reads as a short
// notice and six lines read as a scannable list with the actions in one column.
import { useId, useMemo } from 'react';
import type { MouseEvent } from 'react';

import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { CircleCheckIcon, InfoIcon, PauseIcon, PlayIcon, Repeat2Icon, type LucideIcon } from 'lucide-react';

import { StatusBadge, type StatusTone } from '@/components/status-badge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useDialogs } from '@/lib/dialogs';
import { formatCount } from '@/lib/format';
import { useNow, useOverviewState } from '@/lib/overview-store';
import { cn } from '@/lib/utils';

import {
  attentionCount,
  attentionItems,
  quietLine,
  type AttentionItem,
  type AttentionLevel,
  type QuietLine
} from './attention-model';

/** The section renders the attention lines again every 15 s, so "4 min ago" stays current. */
const TICK_MS = 15_000;

const LEVEL: Record<AttentionLevel, { tone: StatusTone; text: string; icon?: LucideIcon }> = {
  critical: { tone: 'critical', text: 'Critical' },
  paused: { tone: 'neutral', text: 'Paused', icon: PauseIcon },
  low: { tone: 'warning', text: 'Low' },
  unknown: { tone: 'neutral', text: 'Not checked' }
};

const FADE = { duration: 0.15, ease: 'easeOut' } as const;

function ItemAction({ item }: { item: AttentionItem }) {
  const { openPause, openRebalance } = useDialogs();
  const action = item.action;
  if (action === null) return null;
  switch (action.kind) {
    case 'resume':
      return (
        <Button
          variant="outline"
          size="sm"
          aria-label={action.label}
          onClick={(event: MouseEvent<HTMLButtonElement>) => openPause(item.chainId, { opener: event.currentTarget })}
        >
          <PlayIcon aria-hidden="true" />
          Resume
        </Button>
      );
    case 'rebalance':
      // While a rebalance runs, the sheet shows that flow, so this button needs no disabled state.
      return (
        <Button
          variant="outline"
          size="sm"
          aria-label={action.label}
          onClick={(event: MouseEvent<HTMLButtonElement>) =>
            openRebalance(item.chainId, { token: action.token, opener: event.currentTarget })
          }
        >
          <Repeat2Icon aria-hidden="true" />
          {`Rebalance ${action.symbol}`}
        </Button>
      );
    default:
      return null;
  }
}

function ItemRow({ item }: { item: AttentionItem }) {
  const reduce = useReducedMotion();
  const level = LEVEL[item.level];
  // Reduced motion: a fade only, no change of height.
  const hidden = reduce ? { opacity: 0 } : { opacity: 0, height: 0 };
  const shown = reduce ? { opacity: 1 } : { opacity: 1, height: 'auto' };
  return (
    <motion.li
      layout={reduce ? false : 'position'}
      initial={hidden}
      animate={shown}
      exit={hidden}
      transition={FADE}
      data-level={item.level}
      className="overflow-hidden"
    >
      {/*
        From `sm`: three columns. The badge column has one width in every row, so the chain names line up.
        On a phone: the badge starts the text, and the text wraps under it; the action is under the text.
      */}
      <div className="flex min-h-14 flex-col items-start justify-center gap-2 px-4 py-3 sm:grid sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:items-center sm:gap-x-3 sm:px-6">
        <div className="hidden w-28 sm:block">
          <StatusBadge tone={level.tone} icon={level.icon}>
            {level.text}
          </StatusBadge>
        </div>
        <p className="min-w-0 text-sm break-words">
          <StatusBadge tone={level.tone} icon={level.icon} className="mr-2 align-text-bottom sm:hidden">
            {level.text}
          </StatusBadge>
          <span className="font-medium">{item.chainName}</span>
          <span className="text-muted-foreground">{`: ${item.text}`}</span>
        </p>
        {item.action === null ? null : (
          <div className="sm:justify-self-end">
            <ItemAction item={item} />
          </div>
        )}
      </div>
    </motion.li>
  );
}

function AttentionList({ items }: { items: AttentionItem[] }) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId}>
      <Card className="gap-0 py-0">
        {/* One row: the title and the count. Flex, not the two-row grid of CardHeader, so the title is centred. */}
        <CardHeader className="flex items-center justify-between border-b px-4 py-3 sm:px-6 [.border-b]:pb-3">
          <CardTitle>
            <h2 id={titleId} className="text-base leading-none font-semibold tracking-tight">
              Needs attention
            </h2>
          </CardTitle>
          <CardAction className="self-center">
            <Badge variant="secondary" className="numeric" aria-label={`${formatCount(items.length)} items`}>
              {formatCount(items.length)}
            </Badge>
          </CardAction>
        </CardHeader>
        <ul className="divide-y">
          <AnimatePresence initial={false}>
            {items.map(item => (
              <ItemRow key={item.key} item={item} />
            ))}
          </AnimatePresence>
        </ul>
      </Card>
    </section>
  );
}

/** The one quiet line of a page with nothing to act on. */
function AllClear({ line }: { line: QuietLine }) {
  const Icon = line.served ? CircleCheckIcon : InfoIcon;
  return (
    <section aria-label="Needs attention">
      <p role="status" className="text-muted-foreground flex min-h-8 items-center gap-2 text-sm">
        <Icon aria-hidden="true" className={cn('size-4 shrink-0', line.served && 'text-success')} />
        {line.text}
      </p>
    </section>
  );
}

function Loading() {
  return (
    <section aria-label="Needs attention" aria-busy="true">
      <div className="flex min-h-8 items-center gap-2">
        <Skeleton className="size-4 rounded-full" />
        <Skeleton className="h-4 w-48" />
      </div>
    </section>
  );
}

const COUNT_CLASS: Record<StatusTone, string> = {
  critical: 'bg-destructive text-white dark:bg-destructive/80',
  warning: 'bg-warning text-black',
  neutral: 'bg-muted-foreground/20 text-foreground',
  success: 'bg-success text-white',
  info: 'bg-info text-white'
};

/**
 * The count of the "Needs attention" lines, for the Overview tab while another tab is open: the colour of the most
 * severe line, and the words for a screen reader. Nothing when no chain needs an operator.
 */
export function AttentionTabCount() {
  const { overview } = useOverviewState();
  const summary = useMemo(
    () => (overview === null ? null : attentionCount(attentionItems(overview, Date.now()))),
    [overview]
  );
  if (summary === null) return null;
  const level = LEVEL[summary.level];
  const words = `${formatCount(summary.count)} ${summary.count === 1 ? 'item needs' : 'items need'} attention`;
  return (
    <span
      className={cn(
        'numeric inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[0.6875rem] leading-none font-semibold',
        COUNT_CLASS[level.tone]
      )}
    >
      <span aria-hidden="true">{formatCount(summary.count)}</span>
      <span className="sr-only">{`, ${words}`}</span>
    </span>
  );
}

export function AttentionSection() {
  const { overview, failedSince } = useOverviewState();
  const now = useNow(TICK_MS);
  const items = useMemo(() => (overview === null ? null : attentionItems(overview, now)), [overview, now]);

  let state: 'loading' | 'clear' | 'list' = 'loading';
  let body = <Loading />;
  if (overview !== null && items !== null && items.length === 0) {
    state = 'clear';
    body = <AllClear line={quietLine(overview.chains.length, failedSince !== 0)} />;
  } else if (items !== null) {
    state = 'list';
    body = <AttentionList items={items} />;
  }

  // The three states change with a short fade; the rows of the list move on their own (ItemRow).
  return (
    <AnimatePresence initial={false} mode="wait">
      <motion.div key={state} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={FADE}>
        {body}
      </motion.div>
    </AnimatePresence>
  );
}
