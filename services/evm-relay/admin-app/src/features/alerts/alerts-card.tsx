// The "Low-gas email alerts" card of the Configuration tab: the rule, the Google account that sends the alerts (the
// sender), and its actions. Connect is a plain link: a top-level navigation to the Worker, which sends the operator
// to Google and back (use-sender-return.ts reads the result). Send a test email and Disconnect are writes. The words
// are in alerts-model.ts.
// The change log records a connect and a disconnect, so the change log reads again after them; a test email is not
// a change.
import { useId, useState } from 'react';

import { CircleCheckIcon, InfoIcon, MailIcon, SendIcon, UnplugIcon } from 'lucide-react';

import { ConfirmDialog } from '@/components/confirm-dialog';
import { DialogMessage } from '@/components/dialog-message';
import { InlineError } from '@/components/inline-error';
import { TimeTooltip } from '@/components/relative-time';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toaster';
import { SENDER_LOGIN_PATH, postDisconnectSender, postTestEmail } from '@/lib/api';
import type { AlertsView } from '@/lib/api';
import { outcomeUnknown, writeErrorText, writeWithTimeout } from '@/lib/control-model';
import { SESSION_TEXT, SIGN_IN_LABEL, SIGN_IN_PATH, errorText, isSessionError } from '@/lib/errors';
import { useNow, useOverview, useOverviewActions } from '@/lib/overview-store';
import { announceWrite } from '@/lib/write-log';

import {
  ALERTS_TITLE,
  CONNECT_GRANT_TEXT,
  DISCONNECT_DONE_TEXT,
  DISCONNECT_TEXT,
  senderCardView,
  teamRuleText,
  testDoneText
} from './alerts-model';

/** The id of the card: the focus goes here after a disconnect (its button goes away). */
export const ALERTS_CARD_ID = 'alerts-card';

const CARD_FOCUS = 'scroll-mt-32 outline-none focus-visible:ring-ring/50 focus-visible:ring-[3px]';

type TestPhase = 'idle' | 'sending' | 'failed';
type DisconnectPhase = 'closed' | 'confirm' | 'sending' | 'failed' | 'session';

function Header() {
  return (
    <CardHeader>
      <CardTitle>
        <h2 className="text-base leading-none font-semibold tracking-tight">{ALERTS_TITLE}</h2>
      </CardTitle>
      <CardDescription>The relay emails the operators when a chain runs low on gas.</CardDescription>
    </CardHeader>
  );
}

function LoadingCard() {
  return (
    <Card aria-busy="true">
      <Header />
      <CardContent className="flex flex-col gap-3">
        <span className="sr-only">Loading the email alerts.</span>
        <Skeleton aria-hidden="true" className="h-4 w-full max-w-xl" />
        <Skeleton aria-hidden="true" className="h-16 w-full max-w-md" />
      </CardContent>
    </Card>
  );
}

function ConnectAction() {
  return (
    <div className="flex flex-col items-start gap-2">
      <Button asChild size="sm">
        {/* A top-level navigation, not a request: the Worker sends the operator to Google. */}
        <a href={SENDER_LOGIN_PATH}>
          <MailIcon aria-hidden="true" />
          Connect my Google account
        </a>
      </Button>
      <p className="text-muted-foreground max-w-xl text-xs">{CONNECT_GRANT_TEXT}</p>
    </div>
  );
}

function SenderPanel({ alerts, operator }: { alerts: AlertsView; operator: string }) {
  const now = useNow(15_000);
  const { applyAlerts, endSession, refresh } = useOverviewActions();
  const [test, setTest] = useState<TestPhase>('idle');
  const [testError, setTestError] = useState<string | null>(null);
  const [disconnect, setDisconnect] = useState<DisconnectPhase>('closed');
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const testErrorId = useId();
  const view = senderCardView(alerts, operator, now);

  const sendTest = async () => {
    if (test === 'sending') return;
    setTest('sending');
    setTestError(null);
    try {
      await writeWithTimeout(signal => postTestEmail(signal));
      setTest('idle');
      toast.success(testDoneText(operator));
    } catch (error) {
      const session = isSessionError(error);
      if (session) endSession();
      setTest('failed');
      setTestError(session ? SESSION_TEXT : errorText(error));
    }
  };

  const sendDisconnect = async () => {
    setDisconnect('sending');
    setDisconnectError(null);
    try {
      const answer = await writeWithTimeout(signal => postDisconnectSender(signal));
      applyAlerts(answer);
      setDisconnect('closed');
      setTest('idle');
      setTestError(null);
      toast.success(DISCONNECT_DONE_TEXT);
      announceWrite();
      // The button that opened the dialog goes away with the sender: the card gets the focus.
      window.requestAnimationFrame(() => document.getElementById(ALERTS_CARD_ID)?.focus());
    } catch (error) {
      const session = isSessionError(error);
      if (session) endSession();
      if (outcomeUnknown(error)) refresh().catch(() => {});
      setDisconnect(session ? 'session' : 'failed');
      setDisconnectError(session ? SESSION_TEXT : writeErrorText(error));
    }
  };

  switch (view.kind) {
    case 'unsupported':
      return (
        <p className="text-muted-foreground flex items-start gap-2 text-sm">
          <InfoIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {view.text}
        </p>
      );
    case 'none':
      return (
        <div className="flex flex-col gap-4">
          <p className="text-muted-foreground flex items-start gap-2 text-sm" data-sender="none">
            <InfoIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            {view.text}
          </p>
          <ConnectAction />
        </div>
      );
    case 'connected':
      return (
        <div className="flex flex-col gap-4">
          <div className="flex min-w-0 flex-col gap-1.5 rounded-lg border p-3" data-sender="connected">
            <span className="text-muted-foreground text-xs font-medium">Sender</span>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <CircleCheckIcon aria-hidden="true" className="text-success size-4 shrink-0" />
              <span className="min-w-0 text-sm font-medium break-all">{view.email}</span>
              {view.mine ? (
                <Badge variant="outline" className="text-muted-foreground font-normal">
                  You
                </Badge>
              ) : null}
            </div>
            {alerts.sender === null ? null : (
              <TimeTooltip
                at={alerts.sender.at}
                text={view.detail}
                className="text-muted-foreground self-start text-xs"
              />
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              aria-busy={test === 'sending' || undefined}
              aria-disabled={test === 'sending' || undefined}
              aria-describedby={testError === null ? undefined : testErrorId}
              onClick={() => {
                sendTest().catch(() => {});
              }}
            >
              {test === 'sending' ? (
                <Spinner aria-hidden="true" className="motion-reduce:animate-none" />
              ) : (
                <SendIcon aria-hidden="true" />
              )}
              {test === 'sending' ? 'Sending' : 'Send a test email'}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={() => {
                setDisconnect('confirm');
                setDisconnectError(null);
              }}
            >
              <UnplugIcon aria-hidden="true" />
              Disconnect
            </Button>
          </div>
          <div aria-live="polite" className="empty:hidden">
            {testError === null ? null : (
              <InlineError id={testErrorId} className="text-sm">
                {testError}
              </InlineError>
            )}
          </div>
          <ConfirmDialog
            open={disconnect !== 'closed'}
            onOpenChange={open => {
              if (!open && disconnect !== 'sending') setDisconnect('closed');
            }}
            title="Disconnect the sender?"
            description={DISCONNECT_TEXT}
            confirmLabel={disconnectLabel(disconnect)}
            busyLabel="Disconnecting"
            tone="destructive"
            busy={disconnect === 'sending'}
            onConfirm={() => {
              if (disconnect === 'session') {
                window.location.assign(SIGN_IN_PATH);
                return;
              }
              sendDisconnect().catch(() => {});
            }}
          >
            <div aria-live="polite" className="empty:hidden">
              {disconnectError === null ? null : <DialogMessage tone="critical" text={disconnectError} />}
            </div>
          </ConfirmDialog>
        </div>
      );
  }
}

function disconnectLabel(phase: DisconnectPhase): string {
  switch (phase) {
    case 'failed':
      return 'Try again';
    case 'session':
      return SIGN_IN_LABEL;
    default:
      return 'Disconnect';
  }
}

export function AlertsCard() {
  const overview = useOverview();
  if (overview === null) return <LoadingCard />;
  const alerts = overview.alerts;
  // A Worker with no alerts: no card.
  if (alerts === null) return null;
  return (
    <Card id={ALERTS_CARD_ID} tabIndex={-1} className={CARD_FOCUS} data-alerts-card="">
      <Header />
      <CardContent className="flex flex-col gap-4">
        {alerts.senderSupported ? <p className="max-w-3xl text-sm">{teamRuleText(alerts)}</p> : null}
        <SenderPanel alerts={alerts} operator={overview.operator} />
      </CardContent>
    </Card>
  );
}
