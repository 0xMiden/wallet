// The flow bar of the gas bridge: a compact bar at the bottom of the page while a bridge runs with the sheet closed, or
// while its result waits for the operator. "Show" opens the sheet of the flow again. The same shape as the flow bar of
// the rebalance.
//
// App.tsx mounts this bar right after the flow bar of the rebalance. Both stick to the bottom of the window. When the
// bar before this one shows (it is not empty), this bar sticks higher, so the two bars do not cover each other.
import { forwardRef } from 'react';

import { AnimatePresence, motion } from 'framer-motion';
import { CircleCheckIcon, CircleXIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

import type { FlowBarView } from './bridge-model';

export interface FlowBarProps {
  /** Null hides the bar. */
  view: FlowBarView | null;
  onShow: (opener: HTMLElement) => void;
}

function BarIcon({ tone }: { tone: FlowBarView['tone'] }) {
  switch (tone) {
    case 'success':
      return <CircleCheckIcon aria-hidden="true" className="text-success size-4 shrink-0" />;
    case 'critical':
      return <CircleXIcon aria-hidden="true" className="text-destructive size-4 shrink-0" />;
    default:
      return <Spinner aria-hidden="true" className="text-info size-4 shrink-0 motion-reduce:animate-none" />;
  }
}

export const FlowBar = forwardRef<HTMLButtonElement, FlowBarProps>(function FlowBar({ view, onShow }, ref) {
  return (
    <div className="pointer-events-none sticky bottom-4 z-40 -mt-4 flex justify-end empty:hidden [:not(:empty)+&]:bottom-[4.75rem]">
      <AnimatePresence initial={false}>
        {view === null ? null : (
          <motion.div
            key="bridge-flow-bar"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            transition={{ duration: 0.2, ease: 'easeOut' }}
            data-tone={view.tone}
            className={cn(
              'bg-popover text-popover-foreground pointer-events-auto flex w-full items-center gap-3 rounded-xl border py-2 pr-2 pl-4 shadow-lg sm:w-auto sm:max-w-md',
              view.tone === 'critical' ? 'border-destructive/40' : '',
              view.tone === 'success' ? 'border-success/40' : ''
            )}
          >
            <BarIcon tone={view.tone} />
            <span role="status" className="min-w-0 flex-1 text-sm">
              {view.text}
            </span>
            <Button
              ref={ref}
              type="button"
              variant="outline"
              size="sm"
              aria-label={`Show the gas bridge. ${view.text}`}
              onClick={event => onShow(event.currentTarget)}
            >
              Show
            </Button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
});
