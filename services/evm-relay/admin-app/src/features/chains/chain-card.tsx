// One card for each served chain. In two seconds an operator must see: is the chain healthy (the badge), how many
// relays the gas pays for (the number and the meter), and what to do (the actions in the footer). Every value comes
// from chain-model.ts. The card has the actions of the money and of the deposits (Rebalance, Bridge gas, Pause or
// Resume); the
// targets are edited on the Configuration tab, and the "Configure" link goes to the row of the chain there.
import { useId } from 'react';
import type { MouseEvent, ReactNode } from 'react';

import {
  ArrowDownToLineIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  Repeat2Icon,
  type LucideIcon
} from 'lucide-react';

import { Stat, StatList } from '@/components/stat-card';
import { StatusBadge } from '@/components/status-badge';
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
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { Chain, ChainOk, Limits } from '@/lib/api';
import { useDialogs } from '@/lib/dialogs';
import { useNow, useOverviewActions, useOverviewState } from '@/lib/overview-store';
import { cn } from '@/lib/utils';

import {
  bridgeAction,
  chainStatus,
  charges,
  configureLink,
  controls,
  costPerRelay,
  gasBalance,
  gasSpent,
  pauseAction,
  rebalanceAction,
  relayCounts,
  runway,
  stablecoins,
  UNAVAILABLE_TEXT,
  UNAVAILABLE_TITLE,
  type ActionView,
  type ChargesView,
  type ControlsView
} from './chain-model';
import { RunwayMeter } from './runway-meter';

/** A number with its unit: the unit smaller and muted. */
function Amount({ value, unit, className }: { value: string; unit: string; className?: string }) {
  return (
    <span className={cn('numeric whitespace-nowrap', className)}>
      {value}
      {unit ? <span className="text-muted-foreground ml-1 font-sans text-[0.85em] font-normal">{unit}</span> : null}
    </span>
  );
}

/** The relays-left number, the gas balance and the meter. */
function GasBlock({ chain, limits }: { chain: ChainOk; limits: Limits }) {
  const left = runway(chain, limits);
  const gas = gasBalance(chain);
  return (
    <div className="flex flex-col gap-3">
      <dl className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <dt className="text-muted-foreground text-xs font-medium">Relays left</dt>
          <dd
            className={cn(
              'numeric text-2xl leading-none font-semibold',
              !left.known && 'text-muted-foreground',
              left.known && left.level === 'low' && 'text-warning',
              left.known && left.level === 'critical' && 'text-destructive'
            )}
          >
            {left.text}
          </dd>
        </div>
        <div className="flex min-w-0 flex-col items-end gap-1 text-right">
          <dt className="text-muted-foreground text-xs font-medium">Gas balance</dt>
          <dd className="text-sm font-medium">
            <Amount value={gas.value} unit={gas.unit} />
          </dd>
          {gas.usd ? <dd className="text-muted-foreground numeric text-xs">{gas.usd}</dd> : null}
        </div>
      </dl>
      <RunwayMeter view={left} />
    </div>
  );
}

/** The stablecoins of the relayer: one line for each token, and why a swap is not possible. */
function StablecoinsStat({ chain, limits }: { chain: ChainOk; limits: Limits }) {
  const view = stablecoins(chain, limits);
  return (
    <div data-slot="stat" className="flex min-w-0 flex-col gap-1">
      <dt className="text-muted-foreground text-xs font-medium">Stablecoins</dt>
      {view.rows.length === 0 ? (
        <dd className="text-muted-foreground text-sm">None</dd>
      ) : (
        view.rows.map(row => (
          <dd key={row.key} className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm font-medium">
            <Amount value={row.value} unit={row.symbol} />
            {row.note ? <span className="text-muted-foreground text-xs font-normal">{row.note}</span> : null}
          </dd>
        ))
      )}
      {view.reason ? <dd className="text-muted-foreground text-xs">{view.reason}</dd> : null}
    </div>
  );
}

/** The fee totals of `deduct` mode: what the routes estimated, what the users paid, what the gas cost, and the net. */
function ChargesBlock({ view }: { view: ChargesView }) {
  const figure = (label: string, value: ReactNode) => (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="flex flex-col text-sm font-medium">{value}</dd>
    </div>
  );
  return (
    <section aria-label={view.title} className="bg-muted/50 flex flex-col gap-3 rounded-lg border p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h4 className="text-xs font-medium">{view.title}</h4>
        <p className="flex items-baseline gap-1.5 text-xs whitespace-nowrap">
          <span className="text-muted-foreground">Net</span>
          <span
            className={cn(
              'numeric text-sm font-semibold',
              view.netTone === 'critical' && 'text-destructive',
              view.net === 'No price' && 'text-muted-foreground font-sans font-normal'
            )}
          >
            {view.net}
          </span>
        </p>
      </div>
      <dl className="grid grid-cols-3 gap-3">
        {figure('Estimated', <Amount value={view.estimated.value} unit={view.estimated.unit} />)}
        {figure(
          'Taken',
          view.taken.length === 0 ? (
            <span className="text-muted-foreground font-normal">None</span>
          ) : (
            view.taken.map(item => <Amount key={`${item.unit}-${item.value}`} value={item.value} unit={item.unit} />)
          )
        )}
        {figure('Used', <Amount value={view.used.value} unit={view.used.unit} />)}
      </dl>
    </section>
  );
}

function OkContent({ chain, limits }: { chain: ChainOk; limits: Limits }) {
  const cost = costPerRelay(chain);
  const counts = relayCounts(chain);
  const spent = gasSpent(chain);
  const fees = charges(chain);
  return (
    <>
      <GasBlock chain={chain} limits={limits} />
      <StatList className="grid-cols-2 gap-x-4 gap-y-4 border-t pt-4 sm:grid-cols-2">
        <Stat
          label="Cost per relay"
          value={cost.value === null ? <span className="text-muted-foreground font-sans">Unknown</span> : cost.value}
          unit={cost.value === null ? undefined : cost.unit}
          hint={cost.source || undefined}
        />
        <StablecoinsStat chain={chain} limits={limits} />
        <Stat label="Relays succeeded" value={counts.succeeded} hint={counts.outcomes} />
        <Stat label="Last 24 h" value={counts.last24h} />
        <Stat label="Pending" value={counts.pending} className={counts.hasPending ? 'text-info' : undefined} />
        <Stat label="Gas spent" value={spent.value} unit={spent.unit} hint={spent.usd || undefined} />
      </StatList>
      {fees === null ? null : <ChargesBlock view={fees} />}
    </>
  );
}

/** The designed error state of a chain that the Worker could not check. The controls in the footer still work. */
function UnavailableContent() {
  const { refreshing } = useOverviewState();
  const { refresh } = useOverviewActions();
  return (
    <div className="flex flex-col items-start gap-2 rounded-lg border border-dashed p-4">
      <p className="flex items-center gap-2 text-sm font-medium">
        <CircleAlertIcon aria-hidden="true" className="text-muted-foreground size-4" />
        {UNAVAILABLE_TITLE}
      </p>
      <p className="text-muted-foreground text-sm">{UNAVAILABLE_TEXT}</p>
      <Button
        variant="outline"
        size="sm"
        className="mt-2"
        aria-disabled={refreshing || undefined}
        onClick={() => {
          if (!refreshing) refresh().catch(() => {});
        }}
      >
        {refreshing ? (
          <Spinner aria-hidden="true" role="presentation" className="motion-reduce:animate-none" />
        ) : (
          <RefreshCwIcon aria-hidden="true" />
        )}
        Check again
      </Button>
    </div>
  );
}

/** The targets line and the pause state, above the actions, with the link to the configuration of the chain. */
function ControlsLine({ view, chain }: { view: ControlsView; chain: Chain }) {
  const link = configureLink(chain);
  const configure = (
    <a
      href={link.href}
      aria-label={link.label}
      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 -mx-1 inline-flex shrink-0 items-center gap-0.5 rounded-sm px-1 text-xs font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-[3px]"
    >
      {link.text}
      <ChevronRightIcon aria-hidden="true" className="size-3.5" />
    </a>
  );
  let facts: ReactNode = null;
  switch (view.kind) {
    case 'absent':
      break;
    case 'unread':
      facts = <p className="text-muted-foreground text-xs">{view.text}</p>;
      break;
    default:
      facts = (
        <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
          <dt className="text-muted-foreground">Targets</dt>
          <dd>
            {view.targets}
            {view.setHere ? <span className="text-muted-foreground">, set here</span> : null}
          </dd>
          {view.pausedBy === null ? null : (
            <>
              <dt className="text-muted-foreground">Deposits</dt>
              <dd className="break-words">{view.pausedBy}</dd>
            </>
          )}
        </dl>
      );
  }
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">{facts}</div>
      {configure}
    </div>
  );
}

interface ActionButtonProps {
  view: ActionView;
  icon: LucideIcon;
  primary?: boolean;
  /** Spin the icon: the action shows a flow that runs (a rebalance in progress). */
  busy?: boolean;
  /** The `data-action` of the button, so a dialog can find it again to give back the focus. */
  action: string;
  onPress: (event: MouseEvent<HTMLButtonElement>) => void;
}

/**
 * A footer action. A disabled action keeps its place and its focus (`aria-disabled`), and says why in a tooltip and
 * in its accessible description.
 */
function ActionButton({ view, icon: IconOf, primary = false, busy = false, action, onPress }: ActionButtonProps) {
  const reasonId = useId();
  const button = (
    <Button
      variant={primary ? 'default' : 'outline'}
      size="sm"
      data-action={action}
      aria-label={view.label}
      aria-disabled={view.enabled ? undefined : true}
      aria-describedby={view.reason === null ? undefined : reasonId}
      className="min-w-0 flex-auto aria-disabled:pointer-events-auto aria-disabled:cursor-not-allowed"
      onClick={event => {
        if (view.enabled) onPress(event);
      }}
    >
      {busy ? (
        <Spinner aria-hidden="true" role="presentation" className="text-info motion-reduce:animate-none" />
      ) : (
        <IconOf aria-hidden="true" className="hidden @[17rem]/actions:block" />
      )}
      <span className="truncate">{view.text}</span>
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

type Flow = { token: string | null } | null;
type BridgeFlow = { toChainId: number } | null;

interface ActionsProps {
  chain: Chain;
  chains: readonly Chain[];
  limits: Limits;
  flow: Flow;
  bridgeFlow: BridgeFlow;
}

function Actions({ chain, chains, limits, flow, bridgeFlow }: ActionsProps) {
  const dialogs = useDialogs();
  const rebalance = rebalanceAction(chain, limits, flow);
  const bridge = bridgeAction(chain, chains, bridgeFlow);
  const pause = pauseAction(chain);
  return (
    <div className="@container/actions flex w-full gap-2">
      <ActionButton
        view={rebalance}
        icon={Repeat2Icon}
        primary={rebalance.suggested}
        busy={rebalance.running}
        action="rebalance"
        onPress={event => dialogs.openRebalance(chain.chainId, { token: rebalance.token, opener: event.currentTarget })}
      />
      {bridge === null ? null : (
        <ActionButton
          view={bridge}
          icon={ArrowDownToLineIcon}
          busy={bridge.running}
          action="bridge"
          onPress={event => dialogs.openBridge(chain.chainId, { opener: event.currentTarget })}
        />
      )}
      {pause === null ? null : (
        <ActionButton
          view={pause}
          icon={pause.paused ? PlayIcon : PauseIcon}
          action="pause"
          onPress={event => dialogs.openPause(chain.chainId, { opener: event.currentTarget })}
        />
      )}
    </div>
  );
}

export interface ChainCardProps {
  chain: Chain;
  limits: Limits;
  /** Every chain of the overview: the Bridge gas action reads the source chain (Ethereum) among them. */
  chains: readonly Chain[];
  /** The rebalance that runs on this chain now, or null. */
  flow: Flow;
  /** The gas bridge that runs now, to any chain, or null. */
  bridgeFlow: BridgeFlow;
  /** Mark the card for a moment: a link named this chain (`#overview/<chain id>`). */
  marked?: boolean;
}

export function ChainCard({ chain, chains, limits, flow, bridgeFlow, marked = false }: ChainCardProps) {
  const titleId = useId();
  const now = useNow(15_000);
  const status = chainStatus(chain);
  const control = controls(chain, now);
  return (
    <Card
      role="article"
      aria-labelledby={titleId}
      tabIndex={-1}
      data-chain-id={chain.chainId}
      data-chain-target={chain.chainId}
      data-status={status.key}
      data-marked={marked || undefined}
      className="data-[marked]:ring-ring/60 scroll-mt-32 gap-5 outline-none transition-shadow duration-300 data-[marked]:ring-[3px]"
    >
      <CardHeader>
        <CardTitle>
          <h3 id={titleId} className="truncate">
            {chain.name}
          </h3>
        </CardTitle>
        <CardDescription className="numeric text-xs">Chain ID {chain.chainId}</CardDescription>
        <CardAction>
          <StatusBadge tone={status.tone} icon={status.key === 'paused' ? PauseIcon : undefined}>
            {status.text}
          </StatusBadge>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-4">
        {chain.status === 'ok' ? <OkContent chain={chain} limits={limits} /> : <UnavailableContent />}
      </CardContent>
      <CardFooter className="flex-col items-stretch gap-3 border-t pt-4 [.border-t]:pt-4">
        <ControlsLine view={control} chain={chain} />
        <Actions chain={chain} chains={chains} limits={limits} flow={flow} bridgeFlow={bridgeFlow} />
      </CardFooter>
    </Card>
  );
}
