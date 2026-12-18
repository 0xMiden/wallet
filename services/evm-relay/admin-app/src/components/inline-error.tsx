// An error sentence next to the control that failed. Empty text renders nothing, so the alert role announces each
// new sentence.
import type { ReactNode } from 'react';

import { CircleAlertIcon } from 'lucide-react';

import { cn } from '@/lib/utils';

export interface InlineErrorProps {
  children: ReactNode;
  /** For `aria-describedby` of the field or button. */
  id?: string;
  className?: string;
}

export function InlineError({ children, id, className }: InlineErrorProps) {
  if (children === null || children === undefined || children === false || children === '') return null;
  return (
    <p id={id} role="alert" className={cn('text-destructive flex items-start gap-1.5 text-sm', className)}>
      <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}
