// A confirm dialog for an action with an effect (pause a chain, resume it, change the gas mode). Built on AlertDialog:
// a click outside does not close it. The first focus is on Cancel by default, so one stray Enter does not run the
// action; give `initialFocus="confirm"` for an action that undoes a risk (Resume). While `busy`, the action shows a
// spinner and the dialog cannot close. While `disabled`, the action keeps its place and its focus but does nothing
// (the content says why). The label of the action can change with the state: `Pause Base`, `Try again`, `Close`.
import { useRef } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import { InlineError } from '@/components/inline-error';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import type { DialogContentProps } from '@/lib/dialogs';
import { cn } from '@/lib/utils';

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  /**
   * What the action does, under the title: a sentence or a list. It is the accessible description of the dialog. It
   * renders in a <div>, so a list can go here.
   */
  description?: ReactNode;
  /** More content under the description (the last change, a message). */
  children?: ReactNode;
  confirmLabel: string;
  /** The label of the action while `busy`: `Pausing`. Default: `confirmLabel`. */
  busyLabel?: string;
  /** Default `Cancel`. */
  cancelLabel?: string;
  /** `destructive` for an action that takes something away. */
  tone?: 'default' | 'destructive';
  busy?: boolean;
  /** The action cannot run now (the content says why). It keeps its focus; a press does nothing. */
  disabled?: boolean;
  /** The error of the last attempt, under the content. */
  error?: ReactNode;
  onConfirm: () => void;
  /** The first focus. Default `cancel`. */
  initialFocus?: 'cancel' | 'confirm';
  /** The `contentProps` of useDialogSlot: focus return, key repeat guard, canClose. */
  contentProps?: DialogContentProps;
  /** Classes of the content (the width). */
  className?: string;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  confirmLabel,
  busyLabel,
  cancelLabel = 'Cancel',
  tone = 'default',
  busy = false,
  disabled = false,
  error,
  onConfirm,
  initialFocus = 'cancel',
  contentProps,
  className
}: ConfirmDialogProps) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  const blockWhileBusy = (event: Event) => {
    if (busy) event.preventDefault();
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={next => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      <AlertDialogContent
        {...contentProps}
        className={cn('sm:max-w-md', className)}
        onEscapeKeyDown={event => {
          blockWhileBusy(event);
          contentProps?.onEscapeKeyDown(event);
        }}
        onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
          contentProps?.onKeyDown(event);
          // Without a slot: the same guard against a held key.
          if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
        }}
        onOpenAutoFocus={event => {
          contentProps?.onOpenAutoFocus(event);
          if (event.defaultPrevented || initialFocus !== 'confirm') return;
          event.preventDefault();
          confirmRef.current?.focus();
        }}
        aria-busy={busy || undefined}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description ? (
            <AlertDialogDescription asChild>
              <div className="text-muted-foreground text-sm">{description}</div>
            </AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        {children ? <div className="flex flex-col gap-3 text-sm">{children}</div> : null}
        <InlineError>{error}</InlineError>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{cancelLabel}</AlertDialogCancel>
          <Button
            ref={confirmRef}
            type="button"
            variant={tone === 'destructive' ? 'destructive' : 'default'}
            aria-disabled={busy || disabled || undefined}
            onClick={() => {
              if (!busy && !disabled) onConfirm();
            }}
          >
            {busy ? <Spinner aria-hidden="true" role="presentation" className="motion-reduce:animate-none" /> : null}
            {busy ? (busyLabel ?? confirmLabel) : confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
