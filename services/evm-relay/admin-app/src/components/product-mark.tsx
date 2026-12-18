// The mark of the dashboard. public/signin.html draws the same icon (lucide Waypoints) for the sign-in page.
import { WaypointsIcon } from 'lucide-react';

import { cn } from '@/lib/utils';

export function ProductMark({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'bg-primary text-primary-foreground inline-flex size-7 shrink-0 items-center justify-center rounded-md',
        className
      )}
    >
      <WaypointsIcon className="size-4" />
    </span>
  );
}
