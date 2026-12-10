import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { IconButton } from 'components/ui/IconButton';
import { hapticSelection } from 'lib/mobile/haptics';
import { usePerpsAvailability } from 'lib/perps/use-perps-availability';
import { usePredictionsAvailability } from 'lib/predictions/use-predictions-availability';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectRewardsConfig } from 'lib/remote-config/values';
import { navigate } from 'lib/woozie';

import type { CommandAction } from './command-routes';
import { COMMAND_ACTION_ICONS, COMMAND_DESTINATIONS } from './CommandDock';

export function CommandPalette({
  open,
  onOpenChange,
  container
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  container: HTMLElement | null;
}): React.ReactElement {
  const { t } = useTranslation();
  const { canOpenPerps } = usePerpsAvailability();
  const { canOpenPredictions } = usePredictionsAvailability();
  const bridgeSnapshot = useBridgeConfigSnapshot({ load: false });
  const rewardsEnabled = selectRewardsConfig(bridgeSnapshot)?.enabled !== false;
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState<'none' | 'cleared' | CommandAction | 'rewards' | 'explore'>('none');
  const input = useRef<HTMLInputElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  const availableActions: readonly (readonly [CommandAction | 'rewards' | 'explore', IconName])[] = [
    ...COMMAND_ACTION_ICONS,
    ...(canOpenPerps ? [['perps', IconName.Perps] as const] : []),
    ...(canOpenPredictions ? [['predictions', IconName.Predictions] as const] : []),
    ...(rewardsEnabled ? [['rewards', IconName.ProfileBadge] as const] : []),
    ['explore', IconName.Explore]
  ];
  const labelForAction = (action: CommandAction | 'rewards' | 'explore') => {
    if (action === 'bridge') return t('commandBridge');
    if (action === 'predictions') return t('commandPredictions');
    if (action === 'rewards') return t('rewardsTitle');
    return t(action);
  };
  const matches = availableActions.filter(([action]) => {
    const q = query.toLowerCase();
    if (labelForAction(action).toLowerCase().includes(q)) return true;
    return action === 'predictions' && t('predictions').toLowerCase().includes(q);
  });
  const selectedIndex =
    selection === 'none' || selection === 'cleared' ? -1 : matches.findIndex(([action]) => action === selection);
  const activeId = selectedIndex >= 0 ? matches[selectedIndex]?.[0] : undefined;
  useLayoutEffect(() => {
    if (open && activeId !== undefined) activeOption.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeId]);
  useEffect(() => {
    if (!open) {
      setQuery('');
      setSelection('none');
    }
  }, [open]);
  useEffect(() => {
    if (selection !== 'none' && selection !== 'cleared' && selectedIndex === -1) {
      setSelection('cleared');
    }
  }, [selection, selectedIndex]);
  const choose = (action: CommandAction | 'rewards' | 'explore') => {
    hapticSelection();
    onOpenChange(false);
    if (action === 'explore') {
      navigate('/browser');
    } else if (action === 'rewards') {
      navigate('/rewards');
    } else {
      navigate(COMMAND_DESTINATIONS[action]);
    }
  };
  return (
    <Dialog.Portal container={container ?? undefined}>
      <Dialog.Overlay className="fixed inset-0 z-80 bg-scrim" />
      <Dialog.Content
        aria-describedby={undefined}
        onOpenAutoFocus={event => {
          event.preventDefault();
          input.current?.focus();
        }}
        className="fixed left-1/2 top-[15dvh] z-80 flex max-h-[75dvh] w-[min(35rem,calc(100vw-2rem))] -translate-x-1/2 flex-col overflow-hidden rounded-3xl border border-accent-tint-ink/35 bg-page bg-linear-to-br from-fill to-page text-ink shadow-2xl"
      >
        <Dialog.Title className="sr-only">{t('commandSearch')}</Dialog.Title>
        <div className="flex shrink-0 items-center gap-3 border-b border-hairline p-4">
          <Icon name={IconName.Search} size="sm" className="shrink-0 text-accent-tint-ink" aria-hidden="true" />
          <input
            ref={input}
            role="combobox"
            aria-label={t('commandSearch')}
            aria-expanded="true"
            aria-controls="command-palette-options"
            aria-activedescendant={activeId === undefined ? undefined : `command-palette-${activeId}`}
            value={query}
            onChange={event => {
              setQuery(event.target.value);
              setSelection('none');
            }}
            onKeyDown={event => {
              if (event.key === 'ArrowDown' && matches.length) {
                event.preventDefault();
                const nextIndex = selectedIndex < 0 ? 0 : (selectedIndex + 1) % matches.length;
                setSelection(matches[nextIndex]![0]);
              }
              if (event.key === 'ArrowUp' && matches.length) {
                event.preventDefault();
                const nextIndex = selectedIndex <= 0 ? matches.length - 1 : selectedIndex - 1;
                setSelection(matches[nextIndex]![0]);
              }
              if (event.key === 'Enter' && matches.length) {
                event.preventDefault();
                const target =
                  selectedIndex >= 0 ? matches[selectedIndex] : selection === 'none' ? matches[0] : undefined;
                if (target) choose(target[0]);
              }
            }}
            placeholder={t('commandSearch')}
            className="min-w-0 flex-1 rounded-xl border border-hairline bg-page p-3 text-body text-ink outline-none placeholder:text-muted focus-visible:ring-2 focus-visible:ring-accent-tint-ink dark:focus-visible:ring-accent-primary"
          />
          <Dialog.Close asChild>
            <IconButton
              icon={IconName.Close}
              label={t('close')}
              className="focus-visible:ring-accent-tint-ink dark:focus-visible:ring-accent-primary"
            />
          </Dialog.Close>
        </div>
        <div
          id="command-palette-options"
          role="listbox"
          aria-label={t('commandActions')}
          className="min-h-0 overflow-y-auto p-2"
        >
          {matches.map(([action, icon], index) => (
            <button
              id={`command-palette-${action}`}
              ref={index === selectedIndex ? activeOption : undefined}
              role="option"
              aria-selected={index === selectedIndex}
              key={action}
              type="button"
              onClick={() => choose(action)}
              className="flex w-full items-center gap-3 rounded-xl p-2.5 text-left text-body text-ink hover:bg-fill aria-selected:bg-accent-tint focus-visible:outline-2 focus-visible:outline-accent-tint-ink dark:focus-visible:outline-accent-primary"
            >
              <span
                className={`grid size-9 shrink-0 place-items-center rounded-xl border bg-fill text-accent-tint-ink ${
                  index === selectedIndex ? 'border-accent-tint-ink dark:border-hairline' : 'border-hairline'
                }`}
              >
                <Icon name={icon} size="sm" aria-hidden="true" />
              </span>
              <span>{labelForAction(action)}</span>
            </button>
          ))}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  );
}
