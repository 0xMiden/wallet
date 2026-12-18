// A small toaster with the call surface of `sonner` (toast(), toast.success(), toast.error(), toast.dismiss()).
// The dashboard does not use sonner: it adds a <style> element at run time, which the page CSP refuses. This one uses
// only Tailwind classes and Framer Motion (which sets element.style, which the CSP allows).
//
// Mount <Toaster /> once (App.tsx does). Call toast() from any place, also outside React.
import * as React from 'react';

import { AnimatePresence, motion } from 'framer-motion';
import { CircleCheckIcon, CircleXIcon, InfoIcon, TriangleAlertIcon, XIcon } from 'lucide-react';
import { createPortal } from 'react-dom';

import { cn } from '@/lib/utils';

export type ToastTone = 'default' | 'success' | 'info' | 'warning' | 'error';

export interface ToastOptions {
  /** A second line under the title. */
  description?: string;
  /** Milliseconds on screen. Default 5000, and 8000 for `error`. Infinity keeps it until the operator closes it. */
  duration?: number;
  /** Give the same id to replace a toast in place (for example a progress message). */
  id?: string;
  /** One button in the toast. The toast closes after the click. */
  action?: { label: string; onClick: () => void };
}

interface ToastItem {
  id: string;
  tone: ToastTone;
  title: string;
  description: string | null;
  duration: number;
  action: { label: string; onClick: () => void } | null;
}

/** The most toasts on screen at one time. An older toast goes when a new one comes. */
const VISIBLE = 3;

let items: ToastItem[] = [];
let counter = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function snapshot(): ToastItem[] {
  return items;
}

function show(tone: ToastTone, title: string, options: ToastOptions = {}): string {
  counter += 1;
  const id = options.id ?? `toast-${counter}`;
  const item: ToastItem = {
    id,
    tone,
    title,
    description: options.description ?? null,
    duration: options.duration ?? (tone === 'error' ? 8000 : 5000),
    action: options.action ?? null
  };
  const index = items.findIndex(existing => existing.id === id);
  items =
    index === -1 ? [...items, item].slice(-VISIBLE) : items.map(existing => (existing.id === id ? item : existing));
  emit();
  return id;
}

function dismiss(id?: string): void {
  items = id === undefined ? [] : items.filter(item => item.id !== id);
  emit();
}

/** Show a toast. It returns the id of the toast. */
export const toast = Object.assign((title: string, options?: ToastOptions) => show('default', title, options), {
  success: (title: string, options?: ToastOptions) => show('success', title, options),
  info: (title: string, options?: ToastOptions) => show('info', title, options),
  warning: (title: string, options?: ToastOptions) => show('warning', title, options),
  error: (title: string, options?: ToastOptions) => show('error', title, options),
  /** Close one toast, or all toasts when no id is given. */
  dismiss
});

function ToneIcon({ tone }: { tone: ToastTone }) {
  switch (tone) {
    case 'success':
      return <CircleCheckIcon className="text-success size-4" aria-hidden="true" />;
    case 'info':
      return <InfoIcon className="text-info size-4" aria-hidden="true" />;
    case 'warning':
      return <TriangleAlertIcon className="text-warning size-4" aria-hidden="true" />;
    case 'error':
      return <CircleXIcon className="text-destructive size-4" aria-hidden="true" />;
    default:
      return null;
  }
}

function ToastCard({ item }: { item: ToastItem }) {
  const [paused, setPaused] = React.useState(false);

  React.useEffect(() => {
    if (paused || !Number.isFinite(item.duration)) return undefined;
    const timer = window.setTimeout(() => dismiss(item.id), item.duration);
    return () => window.clearTimeout(timer);
  }, [paused, item.id, item.duration]);

  return (
    <motion.li
      layout
      initial={{ opacity: 0, y: 16, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.15 } }}
      transition={{ type: 'spring', stiffness: 420, damping: 34 }}
      data-slot="toast"
      data-tone={item.tone}
      role={item.tone === 'error' ? 'alert' : 'status'}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
      className="bg-popover text-popover-foreground pointer-events-auto flex w-full items-start gap-3 rounded-lg border p-4 shadow-lg"
    >
      {item.tone === 'default' ? null : (
        <span className="mt-0.5 shrink-0">
          <ToneIcon tone={item.tone} />
        </span>
      )}
      <div className="grid min-w-0 flex-1 gap-1">
        <p className="text-sm leading-5 font-medium">{item.title}</p>
        {item.description === null ? null : (
          <p className="text-muted-foreground text-sm leading-5">{item.description}</p>
        )}
        {item.action === null ? null : (
          <div className="pt-1">
            <button
              type="button"
              className="focus-visible:ring-ring/50 bg-primary text-primary-foreground hover:bg-primary/90 inline-flex h-7 items-center rounded-md px-2.5 text-xs font-medium outline-none focus-visible:ring-[3px]"
              onClick={() => {
                item.action?.onClick();
                dismiss(item.id);
              }}
            >
              {item.action.label}
            </button>
          </div>
        )}
      </div>
      <button
        type="button"
        aria-label="Close the notification"
        onClick={() => dismiss(item.id)}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 -mt-1 -mr-1 inline-flex size-6 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-[3px]"
      >
        <XIcon className="size-3.5" />
      </button>
    </motion.li>
  );
}

/** The place of the toasts: bottom right on a wide screen, bottom full width on a phone. */
export function Toaster({ className }: { className?: string }) {
  const list = React.useSyncExternalStore(subscribe, snapshot);
  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => setMounted(true), []);
  if (!mounted) return null;
  return createPortal(
    <section
      aria-label="Notifications"
      data-slot="toaster"
      className={cn(
        'pointer-events-none fixed inset-x-0 bottom-0 z-[100] flex justify-center p-4 sm:inset-x-auto sm:right-0 sm:justify-end',
        className
      )}
    >
      <ol className="flex w-full flex-col gap-2 sm:w-[22rem]">
        <AnimatePresence initial={false}>
          {list.map(item => (
            <ToastCard key={item.id} item={item} />
          ))}
        </AnimatePresence>
      </ol>
    </section>,
    document.body
  );
}
