// The chain selector of the transaction list. Tabs when all the chains fit on one line; a native select when they do
// not (seven chains do not fit at 390 px). The tabs stay in the page while the select shows, but invisible: they
// keep the tab panel labelled, and they give their natural width, so the selector goes back to tabs when the card is
// wide enough again. An invisible element takes no focus and a screen reader does not read it.
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';

import { Label } from '@/components/ui/label';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Skeleton } from '@/components/ui/skeleton';
import { TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';

import type { ChainOption } from './transactions-model';

export interface ChainPickerProps {
  options: ChainOption[];
  /** The chosen chain id, as text (the value of the tabs). */
  value: string;
  onChoose: (chainId: number) => void;
}

/** True when the natural width of the tab list fits in its container. */
function useFits(key: string) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [fits, setFits] = useState(true);

  const measure = useCallback(() => {
    const container = containerRef.current;
    const list = listRef.current;
    if (container === null || list === null) return;
    setFits(list.scrollWidth <= container.clientWidth);
  }, []);

  // Measure again when the labels change (a new overview) and when the card changes its width.
  useLayoutEffect(measure, [measure, key, fits]);
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (container === null) return undefined;
    const observer = new ResizeObserver(() => measure());
    observer.observe(container);
    return () => observer.disconnect();
  }, [measure]);

  return { containerRef, listRef, fits };
}

export function ChainPicker({ options, value, onChoose }: ChainPickerProps) {
  const selectId = useId();
  const key = options.map(option => `${option.chainId}:${option.countText ?? ''}`).join(',');
  const { containerRef, listRef, fits } = useFits(key);

  return (
    <div ref={containerRef} className="relative min-w-0">
      <TabsList
        ref={listRef}
        aria-label="Chain"
        className={cn('h-9 w-max justify-start', fits ? 'max-w-full' : 'invisible absolute top-0 left-0')}
      >
        {options.map(option => (
          <TabsTrigger
            key={option.chainId}
            value={String(option.chainId)}
            aria-label={option.label}
            className="flex-none gap-2 px-2.5"
          >
            {option.name}
            {option.countText === null ? null : (
              <span className="text-muted-foreground font-mono text-xs tabular-nums">{option.countText}</span>
            )}
          </TabsTrigger>
        ))}
      </TabsList>
      {fits ? null : (
        <div className="flex items-center gap-3">
          <Label htmlFor={selectId} className="text-muted-foreground shrink-0 text-xs font-normal">
            Chain
          </Label>
          <NativeSelect
            id={selectId}
            value={value}
            onChange={event => {
              const chosen = options.find(option => String(option.chainId) === event.target.value);
              if (chosen) onChoose(chosen.chainId);
            }}
            className="min-w-48"
          >
            {options.map(option => (
              <NativeSelectOption key={option.chainId} value={String(option.chainId)}>
                {option.countText === null ? `${option.name} (not checked)` : `${option.name} (${option.countText})`}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}
    </div>
  );
}

/** The selector before the first overview: the shape of the tabs. */
export function ChainPickerSkeleton() {
  return (
    <div
      aria-hidden="true"
      className="bg-muted flex h-9 w-fit max-w-full items-center gap-1 overflow-hidden rounded-lg p-[3px]"
    >
      {['w-24', 'w-20', 'w-24', 'w-24', 'w-16', 'w-20', 'w-28'].map((width, index) => (
        <Skeleton key={index} className={cn('bg-background/60 h-full rounded-md', width)} />
      ))}
    </div>
  );
}
