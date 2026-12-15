// One section of the page: a title, an optional description and optional actions, then the content. Every feature
// section uses it, so the titles, the gaps and the actions land in the same place.
import type { ReactNode } from 'react';
import { useId } from 'react';

import { cn } from '@/lib/utils';

export interface PageSectionProps {
  title: ReactNode;
  description?: ReactNode;
  /** Buttons on the right of the title (on a phone, under it). */
  actions?: ReactNode;
  children: ReactNode;
  /** The id of the <section>, for a link or a focus target. */
  id?: string;
  /** Hide the title row but keep the title for a screen reader (for example the summary row). */
  hideTitle?: boolean;
  className?: string;
}

export function PageSection({
  title,
  description,
  actions,
  children,
  id,
  hideTitle = false,
  className
}: PageSectionProps) {
  const titleId = useId();
  return (
    <section
      id={id}
      aria-labelledby={titleId}
      data-slot="page-section"
      className={cn('flex flex-col gap-4', className)}
    >
      <div className={cn('flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between', hideTitle && 'sr-only')}>
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id={titleId} className="text-base leading-none font-semibold tracking-tight">
            {title}
          </h2>
          {description ? <p className="text-muted-foreground text-sm">{description}</p> : null}
        </div>
        {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}
