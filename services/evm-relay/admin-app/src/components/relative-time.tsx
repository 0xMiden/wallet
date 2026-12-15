// A past time as `4 min ago`, with the absolute local time (or a given title) in a tooltip.
// RelativeTime: one time with its own timer, new every `intervalMs`.
// TimeTooltip: the same element for a time text that the caller computes. A list of many rows uses it with one timer
// for the full list (the transaction list), not one timer for each row.
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { absoluteTime, relativeTime } from '@/lib/format';
import { useNow } from '@/lib/overview-store';
import { cn } from '@/lib/utils';

export interface TimeTooltipProps {
  /** Milliseconds since the epoch. */
  at: number;
  /** The text on the page: `4 min ago`. */
  text: string;
  /** The text of the tooltip. Default: the absolute local time of `at`. */
  title?: string;
  className?: string;
}

/** A <time> element that a keyboard can focus, with a tooltip. */
export function TimeTooltip({ at, text, title, className }: TimeTooltipProps) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <time
          dateTime={new Date(at).toISOString()}
          tabIndex={0}
          className={cn('focus-visible:ring-ring/50 rounded-sm outline-none focus-visible:ring-[3px]', className)}
        >
          {text}
        </time>
      </TooltipTrigger>
      <TooltipContent>{title ?? absoluteTime(at)}</TooltipContent>
    </Tooltip>
  );
}

export interface RelativeTimeProps {
  /** Milliseconds since the epoch. */
  at: number;
  /** How often the text changes. Default 15 000 (the "N min ago" texts change every 15 s). */
  intervalMs?: number;
  /** Text before the time: `Updated ` gives `Updated 4 min ago`. */
  prefix?: string;
  /** The text of the tooltip. Default: the absolute local time. */
  title?: string;
  className?: string;
}

export function RelativeTime({ at, intervalMs = 15_000, prefix = '', title, className }: RelativeTimeProps) {
  const now = useNow(intervalMs);
  return <TimeTooltip at={at} text={`${prefix}${relativeTime(at, now)}`} title={title} className={className} />;
}
