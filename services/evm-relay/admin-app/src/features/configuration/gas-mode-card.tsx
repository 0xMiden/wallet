// The gas mode card: the two modes side by side, the mode in effect marked, where it comes from, and the change. A
// change opens the gas mode dialog (gas-mode-dialog.tsx); the card itself sends no request. The views come from
// gas-mode-model.ts.
import { useId } from 'react';
import type { MouseEvent, ReactNode } from 'react';

import { CircleCheckIcon, InfoIcon, RotateCcwIcon, TriangleAlertIcon } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle
} from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useDialogs } from '@/lib/dialogs';
import { useNow, useOverview } from '@/lib/overview-store';
import { cn } from '@/lib/utils';

import { gasModeCardView, type GasModeOption } from './gas-mode-model';

const DESCRIPTION = 'One mode for every chain. It sets who pays the gas of a relay.';

/**
 * The id of the card. The gas mode dialog moves the focus here when its opener is gone: after a change, the button
 * of the new mode and the reset button go away or come.
 */
export const GAS_MODE_CARD_ID = 'gas-mode-card';

/** The card takes the focus from a script only (tabIndex -1), and shows a ring for a keyboard user. */
const CARD_FOCUS = 'scroll-mt-32 outline-none focus-visible:ring-ring/50 focus-visible:ring-[3px]';

function OptionTile({ option }: { option: GasModeOption }) {
  const { openGasMode } = useDialogs();
  const nameId = useId();
  const reasonId = useId();
  const blocked = option.action.kind === 'blocked';
  return (
    <li
      aria-labelledby={nameId}
      data-mode={option.mode}
      data-in-effect={option.inEffect || undefined}
      className={cn(
        'flex flex-col gap-3 rounded-lg border p-4',
        option.inEffect ? 'border-success/50 bg-success/5' : 'bg-card'
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={nameId} className="text-sm font-semibold">
          {option.name}
        </h3>
        {option.inEffect ? (
          <Badge variant="outline" className="border-success/40 bg-success/10 text-foreground gap-1.5">
            <CircleCheckIcon aria-hidden="true" className="text-success" />
            In effect
          </Badge>
        ) : null}
        {option.fromDeploy ? (
          <Badge variant="outline" className="text-muted-foreground font-normal">
            Deploy config
          </Badge>
        ) : null}
      </div>
      <p className="text-muted-foreground text-sm">{option.sentence}</p>
      {option.action.kind === 'blocked' ? (
        <p id={reasonId} className="text-muted-foreground flex items-start gap-2 text-xs">
          <TriangleAlertIcon aria-hidden="true" className="text-warning mt-px size-3.5 shrink-0" />
          <span className="min-w-0 break-words">{option.action.reason}</span>
        </p>
      ) : null}
      {option.action.kind === 'current' ? null : (
        <div className="mt-auto">
          <Button
            variant="outline"
            size="sm"
            aria-disabled={blocked || undefined}
            aria-describedby={blocked ? reasonId : undefined}
            className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            onClick={(event: MouseEvent<HTMLButtonElement>) => {
              if (option.action.kind === 'set') openGasMode(option.mode, { opener: event.currentTarget });
            }}
          >
            {`Use ${option.name}`}
          </Button>
        </div>
      )}
    </li>
  );
}

function Header({ action }: { action?: ReactNode }) {
  return (
    <CardHeader>
      <CardTitle>
        <h2 className="text-base leading-none font-semibold tracking-tight">Gas mode</h2>
      </CardTitle>
      <CardDescription>{DESCRIPTION}</CardDescription>
      {action ? <CardAction>{action}</CardAction> : null}
    </CardHeader>
  );
}

function LoadingCard() {
  return (
    <Card aria-busy="true">
      <Header />
      <CardContent>
        <span className="sr-only">Loading the gas mode.</span>
        <div className="grid gap-3 sm:grid-cols-2" aria-hidden="true">
          {[0, 1].map(index => (
            <div key={index} className="flex flex-col gap-3 rounded-lg border p-4">
              <Skeleton className="h-4 w-20" />
              <Skeleton className="h-4 w-full max-w-64" />
              <Skeleton className="h-8 w-28" />
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

export function GasModeCard() {
  const overview = useOverview();
  const now = useNow(15_000);
  const { openGasMode } = useDialogs();
  if (overview === null) return <LoadingCard />;
  const view = gasModeCardView(overview.mode, overview.gasMode, now);

  if (view.kind === 'read-only') {
    return (
      <Card id={GAS_MODE_CARD_ID} tabIndex={-1} data-gas-mode="read-only" className={CARD_FOCUS}>
        <Header />
        <CardContent className="flex flex-col gap-3">
          <p className="flex items-center gap-2 text-sm">
            <span className="text-muted-foreground">In effect</span>
            <Badge variant="secondary">{view.modeText}</Badge>
          </p>
          <p className="text-muted-foreground flex items-start gap-2 text-sm">
            <InfoIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            {view.line}
          </p>
        </CardContent>
      </Card>
    );
  }

  const reset = view.reset;
  return (
    <Card id={GAS_MODE_CARD_ID} tabIndex={-1} data-gas-mode="ready" className={CARD_FOCUS}>
      <Header
        action={
          reset === null ? null : (
            <Button
              variant="outline"
              size="sm"
              aria-label={reset.label}
              aria-describedby="gas-mode-reset-hint"
              onClick={(event: MouseEvent<HTMLButtonElement>) => openGasMode(null, { opener: event.currentTarget })}
            >
              <RotateCcwIcon aria-hidden="true" />
              <span className="hidden sm:inline">{reset.label}</span>
              <span className="sm:hidden">Reset</span>
            </Button>
          )
        }
      />
      <CardContent>
        <ul aria-label="Gas modes" className="grid gap-3 sm:grid-cols-2">
          {view.options.map(option => (
            <OptionTile key={option.mode} option={option} />
          ))}
        </ul>
      </CardContent>
      <CardFooter className="text-muted-foreground flex-col items-start gap-1 border-t text-xs [.border-t]:pt-4">
        <p>{view.sourceText}</p>
        {view.lastText === null ? null : <p>{view.lastText}</p>}
        {reset === null ? null : <p id="gas-mode-reset-hint">{reset.hint}</p>}
      </CardFooter>
    </Card>
  );
}
