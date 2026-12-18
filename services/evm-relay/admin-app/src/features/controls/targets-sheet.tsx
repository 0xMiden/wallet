// The targets sheet: the contracts that a relayed batch can call on one chain. The operator edits a draft, reviews
// the change, then confirms it. The draft of each chain stays in memory until it is saved or discarded, so a closed
// sheet, a failed request or a refresh does not lose it.
//
// The sheet has two forms, the same as the draft (targets-model.ts):
// - A chain with call rules: one row for each contract of the deploy config, with a label and a switch "Allowed".
// - A chain with `allowedTargets`: a free list. The operator adds, labels and removes any address.
// The rules and the sentences are in targets-model.ts and targets-view.ts.
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { motion } from 'framer-motion';
import {
  CircleAlertIcon,
  CircleCheckIcon,
  PlusIcon,
  RotateCcwIcon,
  ShieldOffIcon,
  TriangleAlertIcon
} from 'lucide-react';

import { AddressText } from '@/components/address-text';
import { InlineError } from '@/components/inline-error';
import { StatusBadge } from '@/components/status-badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { postTargets } from '@/lib/api';
import type { Chain, TargetsView } from '@/lib/api';
import { deployText, outcomeUnknown, scopeText, sourceText, writeWithTimeout } from '@/lib/control-model';
import { useDialogSlot } from '@/lib/dialogs';
import type { DialogRequestOf } from '@/lib/dialogs';
import { SIGN_IN_PATH, isSessionError } from '@/lib/errors';
import { useChain, useNow, useOverviewActions } from '@/lib/overview-store';
import { cn } from '@/lib/utils';
import { writeDone } from '@/lib/write-toast';

import { MAX_TARGETS, checkDraft, draftChanged, initialDraft, reduceDraft, saveRequest } from './targets-model';
import type { Draft, DraftCheck, DraftEvent, DraftRow, SaveRequest } from './targets-model';
import {
  MOVED_TEXT,
  SAVED_TEXT,
  UNREAD_TEXT,
  deployView,
  diffBadge,
  diffItems,
  draftMoved,
  firstProblem,
  focusAfterRowAction,
  footerView,
  labelChangeText,
  listView,
  rowView,
  subtitleText,
  syncDraft
} from './targets-view';
import type { FocusTarget, FooterView, SheetMode } from './targets-view';

interface SheetUi {
  mode: SheetMode;
  /** What the review sends; `reset` sends `targets: null`. */
  pending: SaveRequest | null;
  failure: unknown;
  /** The result of the last save, until the next change. */
  savedText: string;
  /** True after a Review with problems: the footer counts the problems. */
  showProblems: boolean;
}

const EDIT: SheetUi = { mode: 'edit', pending: null, failure: null, savedText: '', showProblems: false };

/** The element ids of the sheet, so the focus can move to a control after the next render. */
const ids = {
  address: (key: number) => `tg-a-${key}`,
  label: (key: number) => `tg-l-${key}`,
  action: (key: number) => `tg-act-${key}`,
  allowed: (key: number) => `tg-sw-${key}`,
  error: (key: number) => `tg-e-${key}`,
  add: 'tg-add',
  review: 'tg-review',
  primary: 'tg-primary',
  reason: 'tg-reason',
  close: 'tg-close'
};

function focusId(target: FocusTarget): string {
  switch (target.field) {
    case 'address':
      return ids.address(target.key);
    case 'label':
      return ids.label(target.key);
    case 'action':
      return ids.action(target.key);
    default:
      return ids.add;
  }
}

/** A short fade in of the edit step or the review step. With reduced motion only the fade stays. */
function Step({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.15, ease: 'easeOut' }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

export function TargetsSheet() {
  const [drafts, setDrafts] = useState<ReadonlyMap<number, Draft>>(() => new Map());
  const [ui, setUi] = useState<SheetUi>(EDIT);
  const [opened, setOpened] = useState<DialogRequestOf<'targets'> | null>(null);
  // The mode for canClose, which runs outside a render: it must see a change at once.
  const modeRef = useRef<SheetMode>('edit');
  modeRef.current = ui.mode;
  const slot = useDialogSlot('targets', {
    canClose: () => modeRef.current !== 'saving',
    // The first focus: the first control of the list, not the close button.
    onOpenAutoFocus: event => {
      event.preventDefault();
      focusStart();
    }
  });
  const chainId = slot.shown?.chainId ?? null;
  const chain = useChain(chainId);
  const control = chain?.control ?? null;
  const { applyControl, endSession, refresh } = useOverviewActions();
  const now = useNow(15_000);
  const bodyRef = useRef<HTMLDivElement>(null);
  /** The id of the element to focus after the next render, or `start` for the first control of the list. */
  const focusNext = useRef<string | null>(null);

  // A new open: the edit mode, with no old message. A write that is out stays.
  if (slot.request !== null && opened !== slot.request) {
    setOpened(slot.request);
    setUi(current => (current.mode === 'saving' ? current : { ...EDIT }));
  }

  useEffect(() => {
    const target = focusNext.current;
    if (target === null) return;
    focusNext.current = null;
    if (target === 'start') {
      focusStart();
      return;
    }
    document.getElementById(target)?.focus();
  });

  /** The first control of the list: a field, else Add a contract, else a row control, else Close. */
  function focusStart() {
    const body = bodyRef.current;
    const usable = (node: Element): node is HTMLElement =>
      node instanceof HTMLElement &&
      !node.hasAttribute('disabled') &&
      node.getAttribute('aria-disabled') !== 'true' &&
      node.getClientRects().length > 0;
    const field = body ? [...body.querySelectorAll('[data-row] input')].find(usable) : undefined;
    const add = document.getElementById(ids.add);
    const rowControl = body ? [...body.querySelectorAll('[data-row] button')].find(usable) : undefined;
    const addButton = add !== null && usable(add) ? add : undefined;
    const target = field ?? addButton ?? rowControl ?? document.getElementById(ids.close);
    target?.focus();
  }

  const targets: TargetsView | null = control?.targets ?? null;
  const draft = chainId === null || targets === null ? null : syncDraft(drafts.get(chainId), targets);
  const chainName = chain?.name ?? 'this chain';

  const setDraft = (id: number, next: Draft) => setDrafts(current => new Map(current).set(id, next));
  const dispatch = (event: DraftEvent) => {
    if (chainId === null || targets === null || ui.mode !== 'edit') return;
    setDrafts(current => new Map(current).set(chainId, reduceDraft(syncDraft(current.get(chainId), targets), event)));
    setUi(current => ({ ...current, savedText: '' }));
  };

  const close = () => {
    if (modeRef.current === 'saving') return;
    // A review that was not sent goes back to the edit mode; the draft stays for the next open.
    setUi(current => ({
      ...current,
      mode: current.mode === 'session' ? 'session' : 'edit',
      pending: null,
      savedText: '',
      showProblems: false
    }));
    slot.close();
  };

  const rootProps = {
    open: slot.rootProps.open,
    onOpenChange: (open: boolean) => {
      if (!open) close();
    }
  };

  const content = chain === null || targets === null || draft === null ? null : { chain, targets, draft };

  const checked: DraftCheck | null =
    content === null
      ? null
      : checkDraft(content.draft, { canReset: content.targets.source === 'dashboard', chainName: content.chain.name });

  const footer: FooterView | null =
    content === null || checked === null
      ? null
      : footerView({
          mode: ui.mode,
          pending: ui.pending,
          failure: ui.failure,
          draft: content.draft,
          checked,
          targets: content.targets,
          chainName: content.chain.name,
          showProblems: ui.showProblems,
          savedText: ui.savedText
        });

  /* Events ------------------------------------------------------------------------------------------------------ */

  const onAdd = () => {
    if (draft === null || checked === null || draft.rules || ui.mode !== 'edit') return;
    if (checked.count >= MAX_TARGETS) return;
    focusNext.current = ids.address(draft.nextKey);
    dispatch({ type: 'add' });
  };

  const onRowAction = (item: DraftRow) => {
    if (draft === null || ui.mode !== 'edit' || draft.rules) return;
    focusNext.current = focusId(focusAfterRowAction(draft, item));
    dispatch({ type: item.removed ? 'restore' : 'remove', key: item.key });
  };

  const onToggle = (item: DraftRow) => {
    if (item.stale) return;
    dispatch({ type: item.removed ? 'on' : 'off', key: item.key });
  };

  const onReset = () => {
    if (targets === null || targets.source !== 'dashboard' || ui.mode !== 'edit') return;
    setUi(current => ({ ...current, mode: 'review', pending: 'reset', failure: null, showProblems: false }));
    focusNext.current = ids.review;
  };

  const onReview = () => {
    if (chainId === null || draft === null || targets === null || !draftChanged(draft)) return;
    const attempted = reduceDraft(draft, { type: 'attempt' });
    setDraft(chainId, attempted);
    const result = checkDraft(attempted, { canReset: targets.source === 'dashboard', chainName });
    if (result.targets === null) {
      setUi(current => ({ ...current, savedText: '', showProblems: true }));
      const problem = firstProblem(attempted, result);
      focusNext.current = problem === null ? 'start' : focusId(problem);
      return;
    }
    const pending = saveRequest(draft, targets, result.targets);
    setUi(current => ({ ...current, mode: 'review', pending, savedText: '', showProblems: false }));
    focusNext.current = ids.review;
  };

  const onBack = () => {
    if (ui.mode !== 'review' && ui.mode !== 'failed') return;
    setUi(current => ({ ...current, mode: 'edit', pending: null, failure: null }));
    focusNext.current = ids.primary;
  };

  const onDiscard = () => {
    if (chainId === null || targets === null || ui.mode === 'saving') return;
    setDraft(chainId, initialDraft(targets));
    setUi(current => ({ ...current, mode: 'edit', pending: null, failure: null, showProblems: false }));
    focusNext.current = 'start';
  };

  const send = async (view: Chain, pending: SaveRequest) => {
    const id = view.chainId;
    const request = { chainId: id, targets: pending === 'reset' ? null : pending };
    modeRef.current = 'saving';
    setUi(current => ({ ...current, mode: 'saving', failure: null }));
    try {
      const answer = await writeWithTimeout(signal => postTargets(request, signal));
      if (answer.chainId !== id) throw new Error('The answer names another chain.');
      applyControl(id, answer.control);
      setDraft(id, initialDraft(answer.control.targets));
      modeRef.current = 'edit';
      setUi({ ...EDIT, savedText: SAVED_TEXT });
      // The sheet shows the result itself: no success toast, only the warning when the change log missed it.
      writeDone(null, answer.logged);
    } catch (error) {
      const session = isSessionError(error);
      modeRef.current = session ? 'session' : 'failed';
      setUi(current => ({ ...current, mode: session ? 'session' : 'failed', failure: error }));
      if (session) endSession();
      if (outcomeUnknown(error)) refresh().catch(() => {});
    }
  };

  const onPrimary = () => {
    if (footer === null || chain === null) return;
    switch (footer.primaryAction) {
      case 'review':
        if (!footer.primaryDisabled) onReview();
        return;
      case 'send':
        if (ui.pending !== null) send(chain, ui.pending).catch(() => {});
        return;
      case 'sign-in':
        window.location.assign(SIGN_IN_PATH);
        return;
      default:
        return;
    }
  };

  /* Render ------------------------------------------------------------------------------------------------------ */

  const editing = ui.mode === 'edit';
  const moved = content !== null && draftMoved(content.draft, content.targets) && ui.mode !== 'saving';

  return (
    <Sheet {...rootProps}>
      <SheetContent
        {...slot.contentProps}
        className="w-full gap-0 p-0 sm:max-w-xl"
        aria-busy={ui.mode === 'saving' || undefined}
      >
        <SheetHeader className="shrink-0 gap-1 border-b px-4 pt-4 pb-3 pr-12 sm:px-6">
          <SheetTitle>Targets</SheetTitle>
          <SheetDescription>{subtitleText(chainName)}</SheetDescription>
          {targets === null ? null : (
            <div className="mt-2 flex flex-col gap-1">
              <p className="text-sm">{scopeText(targets)}</p>
              <p className="text-muted-foreground text-xs">{sourceText(targets, now)}</p>
            </div>
          )}
        </SheetHeader>

        <div
          ref={bodyRef}
          className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6"
        >
          {content === null || checked === null ? (
            <UnreadState />
          ) : (
            <>
              {moved ? (
                <Alert variant="warning" role="presentation">
                  <TriangleAlertIcon aria-hidden="true" />
                  <AlertDescription className="text-foreground flex flex-col items-start gap-2">
                    <span>{MOVED_TEXT}</span>
                    <Button variant="outline" size="sm" onClick={onDiscard}>
                      Discard my changes
                    </Button>
                  </AlertDescription>
                </Alert>
              ) : null}
              {/* No exit step: the new step mounts at once, so the focus can move into it in the same render. */}
              {editing ? (
                <Step key="edit" className="flex flex-col gap-6">
                  <ListSection
                    chain={content.chain}
                    draft={content.draft}
                    checked={checked}
                    locked={!editing}
                    onDispatch={dispatch}
                    onRowAction={onRowAction}
                    onToggle={onToggle}
                    onAdd={onAdd}
                  />
                  <DeploySection chain={content.chain} targets={content.targets} locked={!editing} onReset={onReset} />
                </Step>
              ) : (
                <Step key="review">
                  <ReviewSection
                    chain={content.chain}
                    targets={content.targets}
                    pending={ui.pending}
                    summary={footer?.summary ?? ''}
                    warning={footer?.warning ?? null}
                  />
                </Step>
              )}
            </>
          )}
        </div>

        <SheetFooterBar
          footer={footer}
          editing={editing}
          saving={ui.mode === 'saving'}
          onClose={close}
          onBack={onBack}
          onPrimary={onPrimary}
          onDiscard={onDiscard}
        />
      </SheetContent>
    </Sheet>
  );
}

/* Parts -------------------------------------------------------------------------------------------------------- */

function UnreadState() {
  return (
    <Empty className="border" role="status">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <ShieldOffIcon aria-hidden="true" className="text-muted-foreground" />
        </EmptyMedia>
        <EmptyTitle>Could not read the controls</EmptyTitle>
        <EmptyDescription>{UNREAD_TEXT}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

interface ListSectionProps {
  chain: Chain;
  draft: Draft;
  checked: DraftCheck;
  locked: boolean;
  onDispatch: (event: DraftEvent) => void;
  onRowAction: (item: DraftRow) => void;
  onToggle: (item: DraftRow) => void;
  onAdd: () => void;
}

function ListSection({ chain, draft, checked, locked, onDispatch, onRowAction, onToggle, onAdd }: ListSectionProps) {
  const view = listView(draft, checked, locked);
  return (
    <section aria-labelledby="tg-list-title" className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3">
        <h3 id="tg-list-title" className="text-sm font-semibold">
          {view.title}
        </h3>
        {view.count === '' ? null : <span className="text-muted-foreground numeric text-xs">{view.count}</span>}
      </div>
      {view.empty === '' ? null : (
        <p className="text-muted-foreground rounded-lg border border-dashed px-3 py-4 text-sm">{view.empty}</p>
      )}
      {draft.rows.length === 0 ? null : (
        <ol className="divide-y rounded-lg border" aria-labelledby="tg-list-title">
          {draft.rows.map(item => (
            <TargetRow
              key={item.key}
              chain={chain}
              item={item}
              draft={draft}
              checked={checked}
              locked={locked}
              onDispatch={onDispatch}
              onRowAction={onRowAction}
              onToggle={onToggle}
            />
          ))}
        </ol>
      )}
      <InlineError>{view.error}</InlineError>
      {view.add.hidden ? null : (
        <Button
          id={ids.add}
          variant="outline"
          size="sm"
          className="self-start"
          aria-disabled={view.add.disabled || undefined}
          onClick={() => {
            if (!view.add.disabled) onAdd();
          }}
        >
          <PlusIcon aria-hidden="true" />
          {view.add.text}
        </Button>
      )}
    </section>
  );
}

interface TargetRowProps {
  chain: Chain;
  item: DraftRow;
  draft: Draft;
  checked: DraftCheck;
  locked: boolean;
  onDispatch: (event: DraftEvent) => void;
  onRowAction: (item: DraftRow) => void;
  onToggle: (item: DraftRow) => void;
}

function TargetRow({ chain, item, draft, checked, locked, onDispatch, onRowAction, onToggle }: TargetRowProps) {
  const view = rowView(item, draft, checked.rows.get(item.key) ?? null, chain.name);
  const errorId = ids.error(item.key);
  const errors = [view.addressError, view.labelError, view.refusal].filter((text): text is string => text !== null);
  return (
    <li
      data-row
      data-state={view.state}
      className={cn('flex flex-col gap-2 px-3 py-2.5', view.state === 'stale' && 'bg-muted/40')}
    >
      <div className="flex min-h-8 items-center gap-2">
        {view.needsInput ? (
          <>
            <Label htmlFor={ids.address(item.key)} className="sr-only">
              Address of the new contract
            </Label>
            <Input
              id={ids.address(item.key)}
              className="h-8 min-w-0 flex-1 font-mono text-[0.8125rem] tracking-tight"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="0x…"
              value={item.address}
              disabled={locked}
              aria-invalid={view.addressError !== null || undefined}
              aria-describedby={errorId}
              onChange={event => onDispatch({ type: 'address', key: item.key, value: event.target.value })}
              onBlur={() => onDispatch({ type: 'touch', key: item.key, field: 'address' })}
            />
          </>
        ) : (
          <AddressText value={item.address} explorerBase={chain.explorerAddressUrl} copy className="min-w-0" />
        )}
        {view.badge === null ? null : (
          <StatusBadge tone={view.badge.tone} className="hidden sm:inline-flex">
            {view.badge.text}
          </StatusBadge>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {draft.rules ? (
            view.hasSwitch ? (
              <>
                <Label htmlFor={ids.allowed(item.key)} className="text-muted-foreground text-xs font-normal">
                  Allowed
                </Label>
                <Switch
                  id={ids.allowed(item.key)}
                  checked={view.allowed}
                  disabled={locked}
                  aria-label={`Allowed ${view.short}`}
                  aria-describedby={errorId}
                  onCheckedChange={() => onToggle(item)}
                />
              </>
            ) : null
          ) : (
            <Button
              id={ids.action(item.key)}
              variant="ghost"
              size="sm"
              className="h-8"
              aria-label={view.actionLabel}
              aria-disabled={locked || undefined}
              aria-describedby={errorId}
              onClick={() => {
                if (!locked) onRowAction(item);
              }}
            >
              {view.actionText}
            </Button>
          )}
        </div>
      </div>
      {view.badge === null ? null : (
        <StatusBadge tone={view.badge.tone} className="sm:hidden">
          {view.badge.text}
        </StatusBadge>
      )}
      {view.showLabel ? (
        <>
          <Label htmlFor={ids.label(item.key)} className="sr-only">
            {`Label of ${view.short}`}
          </Label>
          <Input
            id={ids.label(item.key)}
            className="h-8"
            type="text"
            autoComplete="off"
            placeholder="Label (optional)"
            value={item.label}
            disabled={locked}
            aria-invalid={view.labelError !== null || undefined}
            aria-describedby={errorId}
            onChange={event => onDispatch({ type: 'label', key: item.key, value: event.target.value })}
            onBlur={() => onDispatch({ type: 'touch', key: item.key, field: 'label' })}
          />
        </>
      ) : null}
      {view.note === null ? null : (
        <p className={cn('text-xs', view.note.tone === 'low' ? 'text-foreground' : 'text-muted-foreground')}>
          {view.note.text}
        </p>
      )}
      {/* A new row keeps room for one line of error, so the check after the field does not move the rows. */}
      <div id={errorId} className={cn('flex flex-col gap-1 empty:hidden', view.needsInput && 'min-h-5 empty:block')}>
        {errors.map(text => (
          <InlineError key={text} className="text-xs">
            {text}
          </InlineError>
        ))}
      </div>
    </li>
  );
}

interface DeploySectionProps {
  chain: Chain;
  targets: TargetsView;
  locked: boolean;
  onReset: () => void;
}

function DeploySection({ chain, targets, locked, onReset }: DeploySectionProps) {
  const view = deployView(targets);
  if (view.hidden) return null;
  return (
    <section aria-labelledby="tg-deploy-title" className="bg-muted/30 flex flex-col gap-2 rounded-lg border p-3">
      <h3 id="tg-deploy-title" className="text-sm font-semibold">
        Deploy config
      </h3>
      <p className="text-muted-foreground text-sm">{deployText(targets)}</p>
      {view.addresses.length === 0 ? null : (
        <ul className="flex flex-col gap-1">
          {view.addresses.map(address => (
            <li key={address}>
              <AddressText value={address} explorerBase={chain.explorerAddressUrl} copy />
            </li>
          ))}
        </ul>
      )}
      {view.canReset ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          aria-disabled={locked || undefined}
          onClick={() => {
            if (!locked) onReset();
          }}
        >
          <RotateCcwIcon aria-hidden="true" />
          Reset to deploy config
        </Button>
      ) : null}
    </section>
  );
}

interface ReviewSectionProps {
  chain: Chain;
  targets: TargetsView;
  pending: SaveRequest | null;
  summary: string;
  warning: string | null;
}

function ReviewSection({ chain, targets, pending, summary, warning }: ReviewSectionProps) {
  const items = pending === null ? [] : diffItems(targets, pending);
  return (
    <section
      id={ids.review}
      tabIndex={-1}
      aria-labelledby="tg-review-title"
      className="flex flex-col gap-3 rounded-md outline-none"
    >
      <h3 id="tg-review-title" className="text-sm font-semibold">
        {pending === 'reset' ? 'Reset to deploy config' : 'Review the change'}
      </h3>
      <p className="text-sm">{summary}</p>
      {warning === null ? null : (
        <Alert variant="warning" role="presentation">
          <TriangleAlertIcon aria-hidden="true" />
          <AlertDescription className="text-foreground">{warning}</AlertDescription>
        </Alert>
      )}
      {items.length === 0 ? null : (
        <ul className="divide-y rounded-lg border" aria-label="The changes">
          {items.map(item => {
            const badge = diffBadge(item.kind);
            const label = labelChangeText(item);
            return (
              <li
                key={`${item.kind}-${item.address}`}
                className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 px-3 py-2"
              >
                <StatusBadge tone={badge.tone} className="min-w-24 justify-start">
                  {badge.text}
                </StatusBadge>
                <AddressText
                  value={item.address}
                  explorerBase={chain.explorerAddressUrl}
                  copy
                  className="justify-self-start"
                />
                {label === '' ? null : (
                  <span
                    className={cn(
                      'text-muted-foreground col-start-2 truncate text-xs',
                      (item.kind === 'removed' || item.kind === 'off' || item.kind === 'dropped') && 'line-through'
                    )}
                  >
                    {label}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

interface SheetFooterBarProps {
  footer: FooterView | null;
  editing: boolean;
  saving: boolean;
  onClose: () => void;
  onBack: () => void;
  onPrimary: () => void;
  onDiscard: () => void;
}

function FooterMessage({ tone, children }: { tone: 'ok' | 'critical' | 'muted'; children: ReactNode }) {
  switch (tone) {
    case 'ok':
      return (
        <p className="flex items-start gap-1.5 text-sm">
          <CircleCheckIcon aria-hidden="true" className="text-success mt-0.5 size-3.5 shrink-0" />
          <span>{children}</span>
        </p>
      );
    case 'critical':
      return (
        <p className="text-destructive flex items-start gap-1.5 text-sm">
          <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span>{children}</span>
        </p>
      );
    default:
      return <p className="text-muted-foreground text-sm">{children}</p>;
  }
}

function SheetFooterBar({ footer, editing, saving, onClose, onBack, onPrimary, onDiscard }: SheetFooterBarProps) {
  return (
    <div className="bg-background flex shrink-0 flex-col gap-3 border-t px-4 py-3 sm:px-6">
      {footer !== null && editing && footer.summary !== '' ? (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <p className="text-sm font-medium">{footer.summary}</p>
          {footer.showDiscard ? (
            <Button variant="link" size="sm" className="h-auto px-0" onClick={onDiscard}>
              Discard changes
            </Button>
          ) : null}
        </div>
      ) : null}
      <div aria-live="polite" className="empty:hidden">
        {footer?.message ? <FooterMessage tone={footer.message.tone}>{footer.message.text}</FooterMessage> : null}
      </div>
      {footer !== null && editing && footer.message === null && footer.disabledReason !== null ? (
        <p id={ids.reason} className="text-muted-foreground text-sm">
          {footer.disabledReason}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        {footer?.showBack || saving ? (
          <Button variant="outline" aria-disabled={saving || undefined} onClick={saving ? undefined : onBack}>
            Back
          </Button>
        ) : (
          <Button id={ids.close} variant="outline" onClick={onClose}>
            Close
          </Button>
        )}
        {footer === null ? null : (
          <Button
            id={ids.primary}
            aria-disabled={footer.primaryDisabled || undefined}
            aria-describedby={footer.disabledReason !== null && footer.message === null ? ids.reason : undefined}
            onClick={onPrimary}
          >
            {footer.busy ? <Spinner aria-hidden="true" className="motion-reduce:animate-none" /> : null}
            {footer.primaryLabel}
          </Button>
        )}
      </div>
    </div>
  );
}
