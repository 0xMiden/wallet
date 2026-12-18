// An address or a hash: mono, middle truncation, the full value in a tooltip, an optional explorer link and an
// optional copy button. The explorer link is made only from a safe base (explorerUrl of format.ts).
import { ExternalLinkIcon } from 'lucide-react';

import { CopyButton } from '@/components/copy-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { ADDRESS_RE, explorerUrl, HASH_RE, shortHex } from '@/lib/format';
import { cn } from '@/lib/utils';

export interface AddressTextProps {
  /** A 0x address (42 characters) or a 0x hash (66 characters). */
  value: string;
  /**
   * `explorerAddressUrl` (for an address) or `explorerTxUrl` (for a hash) of the chain. With a safe base the value is
   * a link that opens in a new tab.
   */
  explorerBase?: string | null;
  /** Characters kept after `0x`. Default 6. */
  head?: number;
  /** Characters kept at the end. Default 4. */
  tail?: number;
  /** Show a copy button after the value. Default false. */
  copy?: boolean;
  /** The accessible name of the copy button. Default `Copy the address` or `Copy the hash`. */
  copyLabel?: string;
  /** Show the full value, no truncation. */
  full?: boolean;
  className?: string;
}

export function AddressText({
  value,
  explorerBase = null,
  head = 6,
  tail = 4,
  copy = false,
  copyLabel,
  full = false,
  className
}: AddressTextProps) {
  const isHash = HASH_RE.test(value);
  const url = explorerBase === null ? null : explorerUrl(explorerBase, value, isHash ? HASH_RE : ADDRESS_RE);
  const shown = full ? value : shortHex(value, head, tail);
  const textClass = 'font-mono text-[0.8125rem] tracking-tight tabular-nums';

  return (
    <span data-slot="address-text" className={cn('inline-flex min-w-0 items-center gap-0.5', className)}>
      <Tooltip>
        <TooltipTrigger asChild>
          {url === null ? (
            // A tooltip trigger must take focus, so the full value is also there for a keyboard.
            <span
              tabIndex={0}
              className={cn(
                textClass,
                'focus-visible:ring-ring/50 truncate rounded-sm outline-none focus-visible:ring-[3px]'
              )}
            >
              {shown}
            </span>
          ) : (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className={cn(
                textClass,
                'text-foreground decoration-muted-foreground/50 hover:decoration-foreground focus-visible:ring-ring/50 inline-flex items-center gap-1 truncate rounded-sm underline underline-offset-4 outline-none focus-visible:ring-[3px]'
              )}
            >
              {shown}
              <ExternalLinkIcon aria-hidden="true" className="text-muted-foreground size-3 shrink-0" />
              <span className="sr-only">(opens the explorer in a new tab)</span>
            </a>
          )}
        </TooltipTrigger>
        <TooltipContent className="font-mono break-all">{value}</TooltipContent>
      </Tooltip>
      {copy ? <CopyButton value={value} label={copyLabel ?? (isHash ? 'Copy the hash' : 'Copy the address')} /> : null}
    </span>
  );
}
