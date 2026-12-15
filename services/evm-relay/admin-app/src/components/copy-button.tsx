// An icon button that copies a value. For 1.5 s it shows a check (copied) or an X (the browser refused), and the
// tooltip and the live text say the same.
import { useEffect, useState } from 'react';

import { CheckIcon, CopyIcon, XIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { copyText } from '@/lib/clipboard';
import { cn } from '@/lib/utils';

type CopyState = 'idle' | 'copied' | 'failed';

export interface CopyButtonProps {
  value: string;
  /** The accessible name: what the button copies. Default `Copy`. Example: `Copy the relayer address`. */
  label?: string;
  className?: string;
}

function stateText(state: CopyState, label: string): string {
  switch (state) {
    case 'copied':
      return 'Copied';
    case 'failed':
      return 'Copy failed';
    default:
      return label;
  }
}

export function CopyButton({ value, label = 'Copy', className }: CopyButtonProps) {
  const [state, setState] = useState<CopyState>('idle');

  useEffect(() => {
    if (state === 'idle') return undefined;
    const timer = window.setTimeout(() => setState('idle'), 1500);
    return () => window.clearTimeout(timer);
  }, [state]);

  const onClick = async () => {
    setState((await copyText(value)) ? 'copied' : 'failed');
  };

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          className={cn('text-muted-foreground hover:text-foreground size-7', className)}
          onClick={() => {
            onClick().catch(() => setState('failed'));
          }}
        >
          {state === 'idle' ? <CopyIcon className="size-3.5" /> : null}
          {state === 'copied' ? <CheckIcon className="text-success size-3.5" /> : null}
          {state === 'failed' ? <XIcon className="text-destructive size-3.5" /> : null}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{stateText(state, label)}</TooltipContent>
      <span className="sr-only" role="status">
        {state === 'idle' ? '' : stateText(state, label)}
      </span>
    </Tooltip>
  );
}
