// The transaction list of one chain: the chain selector, pending rows first, then the final rows newest first, with
// cursor paging ("Load more"). In `deduct` mode each relay also shows its charge, and a sheet gives the detail.
// The logic is in transactions-model.ts (pure) and use-transaction-list.ts (the requests).
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';

import { AnimatePresence, motion } from 'framer-motion';
import { CircleAlertIcon, InboxIcon, RotateCwIcon, TriangleAlertIcon } from 'lucide-react';

import { InlineError } from '@/components/inline-error';
import { PageSection } from '@/components/page-section';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader } from '@/components/ui/card';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsContent } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { SESSION_TEXT } from '@/lib/errors';
import { useNow, useOverview } from '@/lib/overview-store';

import { ChainPicker, ChainPickerSkeleton } from './chain-picker';
import { ChargeSheet } from './charge-sheet';
import { TransactionsList, TransactionsListSkeleton } from './transactions-list';
import { chainOptions, listView, type ListView, type RowView } from './transactions-model';
import { TransactionsTable } from './transactions-table';
import { useTransactionList } from './use-transaction-list';

/** A refresh shows its spinner only when it takes longer than this, so a fast refresh does not flicker. */
const BUSY_DELAY_MS = 400;

/** True when `flag` has been true for `delayMs`. */
function useDelayedFlag(flag: boolean, delayMs: number): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!flag) {
      setShown(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setShown(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [flag, delayMs]);
  return shown;
}

/** The rows of the list, in the layout of the screen width. The table from `lg` (1024 px), the item list below. */
function Rows({
  view,
  onOpenCharge
}: {
  view: ListView;
  onOpenCharge: (rowId: string, event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const loading = view.phase === 'loading';
  return (
    <>
      <div className="hidden lg:block">
        <TransactionsTable
          rows={view.rows}
          charges={view.charges}
          loading={loading}
          caption={view.caption}
          onOpenCharge={onOpenCharge}
        />
      </div>
      <div className="lg:hidden">
        {loading ? (
          <TransactionsListSkeleton />
        ) : (
          <TransactionsList rows={view.rows} caption={view.caption} onOpenCharge={onOpenCharge} />
        )}
      </div>
    </>
  );
}

function RetryButton({ busy, disabled, onRetry }: { busy: boolean; disabled: boolean; onRetry: () => void }) {
  const button = (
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
  if (!disabled) return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent>{SESSION_TEXT}</TooltipContent>
    </Tooltip>
  );
}

export interface TransactionsSectionProps {
  /** The tab of the list is open. While it is not, the list sends no request (use-transaction-list.ts). */
  active?: boolean;
  /** The chain that a link names (`#transactions/<chain id>`), or null. */
  linkChainId?: number | null;
}

export function TransactionsSection({ active = true, linkChainId = null }: TransactionsSectionProps) {
  const overview = useOverview();
  const now = useNow(15_000);
  const { chainId, list, choose, retry, loadMore, sessionEnded } = useTransactionList(active);

  // A link that names a served chain chooses it, as a click on its tab does.
  const served = overview?.chains.some(item => item.chainId === linkChainId) ?? false;
  useEffect(() => {
    if (active && served && linkChainId !== null) choose(linkChainId);
  }, [active, served, linkChainId, choose]);

  const chains = overview?.chains ?? [];
  const chain = chains.find(item => item.chainId === chainId) ?? null;
  const view = listView(list, chain, overview?.mode ?? '', now, chains);
  const options = chainOptions(chains);
  const slowRefresh = useDelayedFlag(view.refreshing && view.phase === 'rows', BUSY_DELAY_MS);

  // The charge sheet: the row id, and the last row shown, so the sheet keeps its data while it closes.
  const [chargeRowId, setChargeRowId] = useState<string | null>(null);
  const [shownRow, setShownRow] = useState<RowView | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const liveRow = chargeRowId === null ? null : (view.rows.find(row => row.id === chargeRowId) ?? null);
  useEffect(() => {
    if (liveRow !== null) setShownRow(liveRow);
  }, [liveRow]);

  const onOpenCharge = useCallback((rowId: string, event: MouseEvent<HTMLButtonElement>) => {
    openerRef.current = event.currentTarget;
    setChargeRowId(rowId);
  }, []);

  // "Load more" leaves the page when the last page is there: the focus then goes to the count of rows.
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const countRef = useRef<HTMLParagraphElement | null>(null);
  const moreHadFocus = useRef(false);
  useEffect(() => {
    if (!view.hasMore && moreHadFocus.current) {
      moreHadFocus.current = false;
      countRef.current?.focus();
    }
  }, [view.hasMore]);

  const value = chainId === null ? '' : String(chainId);
  const showFooter = view.phase === 'rows';

  return (
    <PageSection
      title="Transactions"
      description="The relays, the rebalance transactions and the gas bridges of each chain."
    >
      <Card className="gap-0 overflow-hidden py-0">
        <Tabs
          value={value}
          onValueChange={next => {
            const chosen = options.find(option => String(option.chainId) === next);
            if (chosen) choose(chosen.chainId);
          }}
          className="gap-0"
        >
          <CardHeader className="flex items-center gap-3 border-b px-4 py-3 sm:px-6 [.border-b]:pb-3">
            <div className="min-w-0 flex-1">
              {options.length === 0 ? (
                <ChainPickerSkeleton />
              ) : (
                <ChainPicker options={options} value={value} onChoose={choose} />
              )}
            </div>
            <div className="flex shrink-0 items-center" aria-live="polite">
              {slowRefresh ? (
                <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
                  <Spinner aria-hidden="true" className="size-3.5 motion-reduce:animate-none" />
                  Refreshing
                </span>
              ) : null}
            </div>
          </CardHeader>

          <TabsContent value={value} tabIndex={-1} className="focus-visible:ring-ring/50 focus-visible:ring-[3px]">
            <AnimatePresence initial={false}>
              {view.phase === 'rows' && view.errorText !== null ? (
                <motion.div
                  key="refresh-error"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.15 }}
                  className="px-4 pt-4 sm:px-6"
                >
                  <Alert variant="warning">
                    <TriangleAlertIcon aria-hidden="true" />
                    <AlertDescription className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <span className="text-foreground">{view.errorText}</span>
                      <RetryButton busy={view.refreshing} disabled={sessionEnded} onRetry={retry} />
                    </AlertDescription>
                  </Alert>
                </motion.div>
              ) : null}
            </AnimatePresence>

            {view.phase === 'loading' || view.phase === 'rows' ? (
              <Rows view={view} onOpenCharge={onOpenCharge} />
            ) : null}

            {view.phase === 'empty' ? (
              <CardContent className="py-6">
                <Empty className="border p-8 md:p-10">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <InboxIcon aria-hidden="true" />
                    </EmptyMedia>
                    <EmptyTitle className="text-base">{view.emptyText}</EmptyTitle>
                    <EmptyDescription>Relays and rebalance transactions show here when they are sent.</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </CardContent>
            ) : null}

            {view.phase === 'failed' ? (
              <CardContent className="py-6">
                <Empty className="border-destructive/30 border p-8 md:p-10">
                  <EmptyHeader>
                    <EmptyMedia variant="icon" className="bg-destructive/10 text-destructive">
                      <CircleAlertIcon aria-hidden="true" />
                    </EmptyMedia>
                    <EmptyTitle className="text-base">Could not load the transactions</EmptyTitle>
                    <EmptyDescription role="alert">{view.errorText}</EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <RetryButton busy={view.refreshing} disabled={sessionEnded} onRetry={retry} />
                  </EmptyContent>
                </Empty>
              </CardContent>
            ) : null}
          </TabsContent>

          {showFooter ? (
            <CardFooter className="flex-col items-stretch gap-3 border-t px-4 py-3 sm:px-6 [.border-t]:pt-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p
                  ref={countRef}
                  tabIndex={-1}
                  className="text-muted-foreground text-sm tabular-nums outline-none"
                  aria-live="polite"
                >
                  {view.showingText}
                </p>
                {view.hasMore ? (
                  <Button
                    ref={moreRef}
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-busy={view.loadingMore || undefined}
                    aria-disabled={view.loadingMore || sessionEnded || undefined}
                    onFocus={() => {
                      moreHadFocus.current = true;
                    }}
                    onBlur={() => {
                      moreHadFocus.current = false;
                    }}
                    onClick={() => {
                      if (!view.loadingMore && !sessionEnded) loadMore();
                    }}
                  >
                    {view.loadingMore ? <Spinner aria-hidden="true" className="motion-reduce:animate-none" /> : null}
                    {view.loadingMore ? 'Loading' : 'Load more'}
                  </Button>
                ) : null}
              </div>
              <InlineError>{view.moreError}</InlineError>
              {view.note === null ? null : <p className="text-muted-foreground text-xs">{view.note}</p>}
            </CardFooter>
          ) : null}
        </Tabs>
      </Card>

      <ChargeSheet
        row={liveRow ?? shownRow}
        chainName={chain?.name ?? 'this chain'}
        open={chargeRowId !== null && (liveRow ?? shownRow) !== null}
        onOpenChange={open => {
          if (!open) setChargeRowId(null);
        }}
        returnFocus={() => {
          const opener = openerRef.current;
          if (opener !== null && opener.isConnected) opener.focus();
        }}
      />
    </PageSection>
  );
}
