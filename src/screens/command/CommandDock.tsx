import React, { useId } from 'react';

import { motion, useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/ui/Button';
import { resolveTabBarMotion } from 'lib/animation';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

import type { CommandAction } from './command-routes';

export const COMMAND_DESTINATIONS: Record<CommandAction, string> = {
  send: '/send',
  receive: '/receive',
  swap: '/swap',
  earn: '/earn',
  markets: '/markets',
  perps: '/perps',
  predictions: '/predictions',
  bridge: '/bridge/deposit'
};

export const COMMAND_ACTION_ICONS = [
  ['send', IconName.Send],
  ['receive', IconName.Receive],
  ['swap', IconName.Convert],
  ['earn', IconName.Earn],
  ['markets', IconName.Markets],
  ['bridge', IconName.BridgeIn]
] as const;

export function CommandDock({ activeAction }: { activeAction?: CommandAction }): React.ReactElement {
  const { t } = useTranslation();
  const id = useId();
  const canMove = useReducedMotion() === false;
  const { highlight } = resolveTabBarMotion(!canMove);
  const actions: readonly (readonly [CommandAction, IconName])[] = COMMAND_ACTION_ICONS;

  return (
    <nav
      aria-label={t('commandActions')}
      className={cn(
        'pointer-events-auto absolute inset-x-0 bottom-4 z-20 mx-auto flex w-[calc(100%-1.5rem)] max-w-[38rem] items-stretch gap-0.5 rounded-[1.625rem] border border-ink/25 bg-fill bg-linear-to-b from-ink/10 to-transparent px-1.5 py-1.5 shadow-2xl ring-1 ring-inset ring-ink/5 supports-backdrop-filter:bg-fill/85 [backdrop-filter:blur(24px)_saturate(1.4)] [-webkit-backdrop-filter:blur(24px)_saturate(1.4)] sm:bottom-6 sm:gap-2 sm:p-2.5'
      )}
    >
      {actions.map(([action, icon]) => {
        const isCurrent =
          activeAction === action ||
          (action === 'markets' && (activeAction === 'perps' || activeAction === 'predictions'));

        return (
          <Button
            key={action}
            size="sm"
            variant={ButtonVariant.CommandShortcut}
            aria-current={isCurrent ? 'page' : undefined}
            className="isolate h-auto min-h-14 gap-1.5 rounded-2xl px-0.5 py-1.5 text-[10px] leading-tight tracking-tight hover:bg-fill-pressed hover:text-accent-tint-ink focus-visible:ring-accent-tint-ink focus-visible:ring-offset-0 dark:focus-visible:ring-accent-primary aria-[current=page]:text-accent-tint-ink sm:px-2 sm:py-2 sm:text-caption"
            onClick={() => navigate(COMMAND_DESTINATIONS[action])}
          >
            {isCurrent && (
              <motion.span
                aria-hidden="true"
                data-testid="command-dock-highlight"
                layoutId={canMove ? `${id}-command-dock-pill` : undefined}
                initial={false}
                transition={highlight}
                style={{ borderRadius: '1rem' }}
                className="pointer-events-none absolute inset-0 -z-10 bg-accent-tint ring-1 ring-inset ring-accent-tint-ink dark:ring-accent-primary/30"
              />
            )}
            <Icon name={icon} aria-hidden="true" className="h-5 w-5 shrink-0" />
            <span className="w-full truncate whitespace-nowrap text-center leading-tight">
              {t(action === 'bridge' ? 'commandBridge' : action)}
            </span>
          </Button>
        );
      })}
    </nav>
  );
}
