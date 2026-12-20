import React, { useRef } from 'react';

import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import {
  CommandWorkbenchSlotsProvider,
  useCommandFlowBack,
  useCommandWorkbenchSlots,
  useCommandWorkbenchSlotsState
} from 'components/flow/FlowPresentation';
import { WorkbenchLayout } from 'components/flow/WorkbenchLayout';
import { cn } from 'lib/ui/util';
import { navigate, useLocation } from 'lib/woozie';

import type { CommandRoute } from './command-routes';

const ROOT_MARKETS_PATHS = new Set([
  '/markets',
  '/markets/spot',
  '/markets/perps',
  '/markets/predictions',
  '/perps',
  '/predictions'
]);

export { useCommandWorkbenchSlots };

export function CommandWorkbench({
  route,
  container,
  children
}: {
  route: Exclude<CommandRoute, { kind: 'dashboard' }>;
  container: HTMLElement | null;
  children: React.ReactNode;
}): React.ReactElement {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const flowContext = useCommandFlowBack();
  const activeBack = flowContext?.activeBack;
  const activeTitle = flowContext?.activeTitle;
  const contentRef = useRef<HTMLDivElement>(null);
  const {
    owner,
    headerOwner,
    setFooterHost,
    setSummaryHost,
    setHeaderCenterHost,
    setHeaderActionsHost,
    slotContextValue
  } = useCommandWorkbenchSlotsState();
  const isMarketsSurface =
    route.kind === 'flow' && (route.action === 'markets' || route.action === 'perps' || route.action === 'predictions');
  const fallbackBack = useBackWithFallback(isMarketsSurface ? '/markets' : '/');
  const isMarketsRootRoute = ROOT_MARKETS_PATHS.has(pathname);
  const defaultTitle =
    route.kind === 'flow'
      ? t(route.action === 'bridge' ? 'commandBridge' : route.action)
      : route.kind === 'activity'
        ? t('activity')
        : route.kind === 'rewards'
          ? t('rewardsTitle')
          : route.kind === 'alerts'
            ? t('alertsTitle')
            : t('commandOperation');
  const title = activeTitle ?? defaultTitle;
  return (
    <Dialog.Root
      open
      modal={false}
      onOpenChange={open => {
        if (!open) navigate('/');
      }}
    >
      <Dialog.Portal container={container ?? undefined}>
        <Dialog.Content
          asChild
          aria-describedby={undefined}
          onOpenAutoFocus={event => {
            event.preventDefault();
            contentRef.current?.focus();
          }}
          onInteractOutside={event => event.preventDefault()}
          onEscapeKeyDown={event => {
            if (
              (event.target instanceof HTMLElement &&
                event.target.closest('[data-command-popover], [data-command-escape-handled]')) ||
              document.querySelector('[data-markets-search-active="true"]')
            ) {
              event.preventDefault();
            }
          }}
        >
          <div
            ref={contentRef}
            tabIndex={-1}
            data-testid={route.kind === 'flow' && route.action === 'markets' ? 'markets-command-workbench' : undefined}
            className={cn(
              'pointer-events-auto relative flex h-full min-h-0 w-full min-w-0 flex-col outline-none sm:h-fit sm:max-h-full',
              isMarketsSurface ? 'max-w-[74rem]' : 'max-w-[66rem]'
            )}
          >
            <Dialog.Title className="sr-only">{title}</Dialog.Title>
            <CommandWorkbenchSlotsProvider value={slotContextValue}>
              <WorkbenchLayout
                title={title}
                onBack={isMarketsRootRoute && !activeBack ? undefined : (activeBack ?? fallbackBack)}
                onMinimize={() => navigate('/')}
                footerOutlet={owner?.footer ? setFooterHost : undefined}
                summaryOutlet={owner?.summary ? setSummaryHost : undefined}
                headerCenterOutlet={setHeaderCenterHost}
                headerActionsOutlet={setHeaderActionsHost}
                hasHeaderCenter={Boolean(headerOwner?.headerCenter)}
              >
                {children}
              </WorkbenchLayout>
            </CommandWorkbenchSlotsProvider>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
