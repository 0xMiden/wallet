// The bell of the header: the low-gas email alerts of the signed-in operator. A click opens a small menu with the rule,
// the switch "Email me" and the sender. The switch writes at once: the menu shows the new state before the answer,
// and goes back with an error sentence when the write fails. The words are in alerts-model.ts.
// The choice is a setting of this operator: the change log does not record it, so the change log does not read again.
import { useState } from 'react';
import type { ReactNode } from 'react';

import { BellOffIcon, BellRingIcon, SlidersHorizontalIcon } from 'lucide-react';

import { InlineError } from '@/components/inline-error';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toaster';
import { postAlerts } from '@/lib/api';
import { outcomeUnknown, writeErrorText, writeWithTimeout } from '@/lib/control-model';
import { SESSION_TEXT, isSessionError } from '@/lib/errors';
import { useOverviewActions, useOverviewState } from '@/lib/overview-store';
import { pageHash } from '@/lib/page-hash';
import { cn } from '@/lib/utils';

import { ALERTS_TITLE, alertsDoneText, bellView, personalRuleText, senderLineText } from './alerts-model';

/** The look of a switch, for a menu item that is the control (role menuitemcheckbox). Not focusable itself. */
function SwitchLook({ on, busy }: { on: boolean; busy: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-state={on ? 'checked' : 'unchecked'}
      className={cn(
        'relative ml-auto inline-flex h-[1.15rem] w-8 shrink-0 items-center rounded-full border border-transparent shadow-xs transition-colors',
        on ? 'bg-primary' : 'bg-input dark:bg-input/80',
        busy && 'opacity-70'
      )}
    >
      <span
        className={cn(
          'block size-4 rounded-full transition-transform motion-reduce:transition-none',
          on
            ? 'bg-background dark:bg-primary-foreground translate-x-[calc(100%-2px)]'
            : 'bg-background dark:bg-foreground'
        )}
      />
    </span>
  );
}

function BellIcon({ state }: { state: ReturnType<typeof bellView>['state'] }) {
  if (state !== 'on') return <BellOffIcon aria-hidden="true" className="text-muted-foreground" />;
  return (
    <span className="relative flex">
      <BellRingIcon aria-hidden="true" />
      {/* The "on" mark: visible without a hover, and not only a colour (the icon is a ringing bell). */}
      <span
        aria-hidden="true"
        className="bg-success ring-background absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2"
      />
    </span>
  );
}

function Line({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn('text-muted-foreground px-2 py-1 text-xs', className)}>{children}</p>;
}

export function AlertsBell() {
  const { overview } = useOverviewState();
  const { applyAlerts, endSession, refresh } = useOverviewActions();
  /** The value on screen while the write is out. Null: the value of the overview. */
  const [pending, setPending] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);

  const alerts = overview?.alerts ?? null;
  if (alerts === null) return null;
  const enabled = pending ?? alerts.enabled;
  const busy = pending !== null;
  const view = bellView(alerts, enabled);

  const toggle = async () => {
    if (busy || !view.canSwitch) return;
    const next = !alerts.enabled;
    setPending(next);
    setError(null);
    try {
      const answer = await writeWithTimeout(signal => postAlerts({ enabled: next }, signal));
      applyAlerts(answer);
      toast.success(alertsDoneText(answer.enabled));
    } catch (failure) {
      const session = isSessionError(failure);
      if (session) endSession();
      if (outcomeUnknown(failure)) refresh().catch(() => {});
      setError(session ? SESSION_TEXT : writeErrorText(failure));
    } finally {
      setPending(null);
    }
  };

  return (
    <DropdownMenu
      onOpenChange={open => {
        if (!open) setError(null);
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={view.label} data-bell={view.state}>
          <BellIcon state={view.state} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[min(20rem,calc(100vw-2rem))]">
        <DropdownMenuLabel className="flex flex-col gap-1 font-normal">
          <span className="text-sm font-medium">{ALERTS_TITLE}</span>
          {view.state === 'unsupported' ? null : (
            <span className="text-muted-foreground text-xs leading-relaxed">{personalRuleText(alerts)}</span>
          )}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          role="menuitemcheckbox"
          aria-checked={view.canSwitch ? enabled : false}
          aria-disabled={!view.canSwitch || busy || undefined}
          className="aria-disabled:opacity-60"
          onSelect={event => {
            // Keep the menu open: it shows the progress and a failure.
            event.preventDefault();
            toggle().catch(() => {});
          }}
        >
          Email me
          {busy ? <Spinner aria-hidden="true" role="presentation" className="ml-auto size-3.5" /> : null}
          <SwitchLook on={view.canSwitch && enabled} busy={busy} />
        </DropdownMenuItem>
        <div aria-live="polite" className="empty:hidden">
          {error === null ? null : <InlineError className="px-2 py-1 text-xs">{error}</InlineError>}
        </div>
        <Line>{senderLineText(alerts)}</Line>
        {view.state === 'no-sender' ? (
          <DropdownMenuItem asChild>
            <a href={pageHash('configuration')}>
              <SlidersHorizontalIcon aria-hidden="true" />
              Open Configuration
            </a>
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
