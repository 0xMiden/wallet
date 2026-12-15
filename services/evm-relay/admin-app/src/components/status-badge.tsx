// A status as Badge + icon + text. The tone is never the only signal: the icon and the text say the same.
import type { ReactNode } from 'react';

import { CircleCheckIcon, CircleIcon, CircleXIcon, InfoIcon, TriangleAlertIcon, type LucideIcon } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

/**
 * `neutral`: no action needed, or no state (paused by choice, not checked). `success`: healthy or done.
 * `warning`: act soon (gas low, a stale read). `critical`: act now (gas critical, a failed transaction).
 * `info`: a fact that is in progress (pending, running).
 */
export type StatusTone = 'neutral' | 'success' | 'warning' | 'critical' | 'info';

const TONE: Record<StatusTone, { icon: LucideIcon; badgeClass: string; iconClass: string }> = {
  neutral: { icon: CircleIcon, badgeClass: 'bg-muted', iconClass: 'text-muted-foreground' },
  success: { icon: CircleCheckIcon, badgeClass: 'border-success/40 bg-success/10', iconClass: 'text-success' },
  warning: { icon: TriangleAlertIcon, badgeClass: 'border-warning/40 bg-warning/10', iconClass: 'text-warning' },
  critical: {
    icon: CircleXIcon,
    badgeClass: 'border-destructive/40 bg-destructive/10',
    iconClass: 'text-destructive'
  },
  info: { icon: InfoIcon, badgeClass: 'border-info/40 bg-info/10', iconClass: 'text-info' }
};

export interface StatusBadgeProps {
  tone: StatusTone;
  /** The status in words, sentence case: `Critical`, `Paused`, `Not checked`. */
  children: ReactNode;
  /** An icon in place of the icon of the tone (for example PauseIcon for `Paused`). */
  icon?: LucideIcon;
  className?: string;
}

export function StatusBadge({ tone, children, icon, className }: StatusBadgeProps) {
  const style = TONE[tone];
  const IconOf = icon ?? style.icon;
  // The neutral dot is small and filled; every other icon is a 12 px outline icon.
  const dot = tone === 'neutral' && icon === undefined;
  return (
    <Badge variant="outline" data-tone={tone} className={cn('text-foreground gap-1.5', style.badgeClass, className)}>
      <IconOf aria-hidden="true" className={cn(style.iconClass, dot ? 'size-2! fill-current' : 'size-3')} />
      {children}
    </Badge>
  );
}
