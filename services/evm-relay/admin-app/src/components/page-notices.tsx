// The notices of the whole page. With data on screen: the session-ended notice or the stale notice, above the
// sections. With no data: a full state in place of the sections (first-load failure, or session ended).
import { AnimatePresence, motion } from 'framer-motion';
import { CircleAlertIcon, LogInIcon, RefreshCwIcon, TriangleAlertIcon } from 'lucide-react';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { SESSION_TEXT, SIGN_IN_LABEL, SIGN_IN_PATH } from '@/lib/errors';
import { gasModeOutage } from '@/lib/gas-mode';
import { useOverviewActions, useOverviewState, useStaleText } from '@/lib/overview-store';
import { pageHash } from '@/lib/page-hash';

const reveal = {
  initial: { opacity: 0, height: 0 },
  animate: { opacity: 1, height: 'auto' },
  exit: { opacity: 0, height: 0 },
  transition: { duration: 0.2, ease: 'easeOut' }
} as const;

/**
 * The notices above the sections of every tab, while data is on screen: the session ended, the data is stale, or the
 * gas mode takes the relay down. `onConfiguration`: the Configuration tab is open, so its link is not shown.
 */
export function PageNotices({ onConfiguration = false }: { onConfiguration?: boolean }) {
  const { overview, sessionEnded } = useOverviewState();
  const staleText = useStaleText();
  const showSession = overview !== null && sessionEnded;
  const showStale = overview !== null && !sessionEnded && staleText !== null;
  const outage = overview === null ? null : gasModeOutage(overview.gasMode);

  // The wrapper takes back the gap of the page column (-mb-8), and each notice brings it again (pb-8). So with no
  // notice the sections do not move down, and the height animation also animates the gap.
  return (
    <div className="-mb-8 flex flex-col" role="status" aria-live="polite">
      <AnimatePresence initial={false}>
        {outage === null ? null : (
          <motion.div key="gas-mode" {...reveal} className="overflow-hidden">
            <div className="pb-8">
              <Alert variant="destructive" role="presentation">
                <CircleAlertIcon aria-hidden="true" />
                <AlertDescription className="text-foreground flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                  <span className="min-w-0 flex-1 basis-80">{outage}</span>
                  {onConfiguration ? null : (
                    <Button asChild size="sm" variant="outline">
                      <a href={pageHash('configuration')}>Open configuration</a>
                    </Button>
                  )}
                </AlertDescription>
              </Alert>
            </div>
          </motion.div>
        )}
        {showSession ? (
          <motion.div key="session" {...reveal} className="overflow-hidden">
            <div className="pb-8">
              <Alert variant="warning" role="presentation">
                <CircleAlertIcon aria-hidden="true" />
                <AlertDescription className="text-foreground flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                  <span>{SESSION_TEXT}</span>
                  <Button asChild size="sm">
                    <a href={SIGN_IN_PATH}>{SIGN_IN_LABEL}</a>
                  </Button>
                </AlertDescription>
              </Alert>
            </div>
          </motion.div>
        ) : null}
        {showStale ? (
          <motion.div key="stale" {...reveal} className="overflow-hidden">
            <div className="pb-8">
              <Alert variant="warning" role="presentation">
                <TriangleAlertIcon aria-hidden="true" />
                <AlertDescription className="text-foreground">{staleText}</AlertDescription>
              </Alert>
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

/** The state of the page when the first read failed: no data to show. */
export function FirstLoadFailure() {
  const { failureText, refreshing } = useOverviewState();
  const { refresh } = useOverviewActions();
  return (
    <Card className="py-0">
      <Empty role="status">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <CircleAlertIcon aria-hidden="true" className="text-destructive" />
          </EmptyMedia>
          <EmptyTitle>Could not load the dashboard</EmptyTitle>
          <EmptyDescription>{`${failureText} The page tries again every 30 s.`}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button
            variant="outline"
            aria-busy={refreshing || undefined}
            onClick={() => {
              refresh().catch(() => {});
            }}
          >
            <RefreshCwIcon aria-hidden="true" className={refreshing ? 'animate-spin motion-reduce:animate-none' : ''} />
            Try again
          </Button>
        </EmptyContent>
      </Empty>
    </Card>
  );
}

/** The state of the page when the session ended before any data came. */
export function SessionEndedState() {
  return (
    <Card className="py-0">
      <Empty role="status">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <LogInIcon aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle>Session ended</EmptyTitle>
          <EmptyDescription>{SESSION_TEXT}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button asChild>
            <a href={SIGN_IN_PATH}>{SIGN_IN_LABEL}</a>
          </Button>
        </EmptyContent>
      </Empty>
    </Card>
  );
}
